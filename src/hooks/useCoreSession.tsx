import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

import { coreAuth, CoreAuthError } from '../services/coreAuth';
import { unregisterPush } from '../utils/native/pushRegister';
import { clearWebNotificationCache } from '../utils/medPlan/notifLocale';
import { clearAccountData, flushSecureStore, get as secureGet, preserveAccountDataLocally, remove as secureRemove, set as secureSet } from '../utils/security/secureStore';
import { resetMedPlanStorage } from '../utils/medPlan/medPlan';
import { reschedulePlanNotifications } from '../utils/medPlan/medPlanNotify';

/**
 * The Application Core session.
 *
 * This is the only session the app has. It used to sit beside an `AuthContext` that
 * spoke to the legacy Worker API, and the two differed in a way worth remembering:
 *
 *   - The Worker handed out a JWT, and the browser derived a **cloud key** from the
 *     password to encrypt backups locally before uploading them.
 *   - The Core hands out an unlock token (`ks_…`) that **is** the key holder: the
 *     server keeps the data key in memory while the session is live, so the browser
 *     needs no key of its own. Signing out — or the idle timeout — drops it.
 *
 * The Worker is gone, so the first bullet is history rather than a second code path.
 * What survives is the rule it forced: nothing in the client should assume it holds a
 * key, and every read goes through the token.
 *
 * The token lives in `localStorage` rather than memory so a refresh does not sign
 * the user out. That is a real trade: any script on the origin can read it. It is
 * the same posture the existing session already takes, and the Core mitigates it by
 * binding the token to a short idle window server-side.
 */

const TOKEN_KEY = 'hrt_core_token';
const USER_KEY = 'hrt_core_user';

export interface CoreUser {
  userId: string;
  username: string;
}

/** The shared session, as consumers see it. Declared rather than inferred from the
 *  implementation, which would make the type circular with the hook that returns it. */
export interface CoreSession {
  user: CoreUser | null;
  token: string | null;
  /** True until a stored token has been checked against the server. */
  restoring: boolean;
  isSignedIn: boolean;
  /**
   * Whether this session holds the data key.
   *
   * Equal to `isSignedIn` today — a `ks_` token *is* the key holder — but named
   * separately because the two are conceptually distinct: one says the server knows
   * who is asking, the other that it will open their records.
   */
  isDataUnlocked: boolean;
  signIn: (
    username: string,
    password: string,
    opts?: { persistent?: boolean },
  ) => Promise<void>;
  register: (
    username: string,
    password: string,
    opts?: { turnstileToken?: string; persistent?: boolean },
  ) => Promise<void>;
  adoptSession: (token: string, userId: string, username: string) => Promise<void>;
  /** `clearLocal` also wipes this device's copy of the account's records. */
  signOut: (opts?: { clearLocal?: boolean }) => Promise<void>;
}

interface CoreSessionState {
  user: CoreUser | null;
  token: string | null;
  /** True until the stored token has been checked against the server. */
  restoring: boolean;
}

function readStored(): {
  token: string | null;
  user: CoreUser | null;
} {
  try {
    const token = secureGet(TOKEN_KEY);
    const rawUser = secureGet(USER_KEY);
    const user = rawUser ? (JSON.parse(rawUser) as CoreUser) : null;
    if (token && user?.userId) return { token, user };
  } catch {
    // Corrupt storage: treat as signed out rather than throwing at import time.
  }
  return { token: null, user: null };
}

const CoreSessionContext = createContext<CoreSession | null>(null);

/**
 * Read the shared session.
 *
 * A context rather than a plain hook because the X landing route renders outside the
 * main app tree, and two `useState` instances would be two sessions: the callback would
 * store a token that the main app never sees. One provider, one state.
 */
export function useCoreSession(): CoreSession {
  const ctx = useContext(CoreSessionContext);
  if (!ctx) throw new Error('useCoreSession must be used within CoreSessionProvider');
  return ctx;
}

export const CoreSessionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const session = useCoreSessionState();
  return <CoreSessionContext.Provider value={session}>{children}</CoreSessionContext.Provider>;
};

function useCoreSessionState() {
  const [state, setState] = useState<CoreSessionState>(() => {
    const { token, user } = readStored();
    // Render the stored session immediately; verify it in the background.
    //
    // This used to report `restoring` whenever a token existed, which meant the
    // account and record screens hid what they already had — the token and the user
    // are read synchronously from storage — until a network round trip came back.
    // The user saw a placeholder flash on every visit, and the flash lasted as long
    // as that round trip, which on a slow path is seconds rather than a blink.
    //
    // The check still runs and still signs the account out if the server refuses the
    // token; what changed is which state wins while we wait. The tokens only came
    // from a previous successful sign-in, so showing them and correcting afterwards
    // is both faster and more honest than showing nothing and revealing them later.
    // `restoring` remains for the one case storage cannot answer: a token with no
    // user, where there is no identity to draw.
    return { token, user, restoring: !!token && !user };
  });

  const persist = useCallback(async (token: string | null, user: CoreUser | null) => {
    setState(s => ({ ...s, token, user, restoring: false }));
    if (token && user) {
      secureSet(TOKEN_KEY, token);
      secureSet(USER_KEY, JSON.stringify(user));
      // The stored token is what a reload restores the session from; land its
      // ciphertext before the sign-in call reports success.
      await flushSecureStore();
    } else {
      secureRemove(TOKEN_KEY);
      secureRemove(USER_KEY);
    }
  }, []);

  // Verify a restored token on mount rather than trusting it. A stale token is the
  // normal case after the server restarts (sessions are in-memory) or after the
  // 30-minute idle window, and the app must not present itself as signed in while
  // every request 401s.
  useEffect(() => {
    const { token } = readStored();
    if (!token) {
      setState(s => ({ ...s, token: null, user: null, restoring: false }));
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        // The call is the check: its answer is not needed, only that it succeeded
        // rather than 401ing.
        await coreAuth.summary(token);
        if (!cancelled) setState(s => ({ ...s, restoring: false }));
      } catch (error) {
        // A lockout or a dead session both mean "sign in again"; a network or
        // transient 503 unavailability failure means we cannot tell, so the token
        // is kept and the app stays signed in until a request actually says otherwise.
        const transient = error instanceof CoreAuthError
          && (error.kind === 'network' || error.kind === 'unavailable');
        if (!cancelled && !transient) {
          // BUG-001 guard: a session adopted while this check was in flight must
          // survive — clear the stored session only when it is still the one this
          // check set out to verify, not one a concurrent sign-in has since landed.
          const storedNow = readStored();
          if (storedNow?.token === token) void persist(null, null);
        } else if (!cancelled) setState(s => ({ ...s, restoring: false }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [persist]);

  /**
   * Sign in with a password.
   *
   * The password being accepted is the whole step: there is no second factor.
   */
  const signIn = useCallback(
    async (
      username: string,
      password: string,
      opts: { persistent?: boolean } = {},
    ): Promise<void> => {
      const session = await coreAuth.login(username, password, opts);
      await persist(session.token, { userId: session.userId, username: session.username });
    },
    [persist],
  );

  /** Create an account, which opens a session straight away. */
  const register = useCallback(
    async (
      username: string,
      password: string,
      opts: { turnstileToken?: string; persistent?: boolean } = {},
    ): Promise<void> => {
      const session = await coreAuth.register(username, password, opts);
      await persist(session.token, { userId: session.userId, username: session.username });
    },
    [persist],
  );

  /** Adopt a session issued somewhere else — the X flow, or an X setup completion. */
  const adoptSession = useCallback(
    (token: string, userId: string, username: string): Promise<void> => {
      // Return the flush promise so callers that reload immediately (OAuthLanding)
      // wait for the encrypted token to land on disk before tearing down the page.
      return persist(token, { userId, username });
    },
    [persist],
  );

  /**
   * Sign out.
   *
   * `clearLocal` is the shared-browser answer: the records are kept by default so
   * the next sign-in on this browser finds them, but a user who is handing the
   * device over can ask for them to be wiped (see `clearAccountData`).
   *
   * The push unregister is awaited while the session token is still valid, because
   * the server needs it to know which account to detach the device from; a failure
   * is queued and replayed on the next launch instead of being swallowed.
   */
  const signOut = useCallback(async (opts: { clearLocal?: boolean } = {}) => {
    const token = state.token;
    const leavingUserId = state.user?.userId ?? null;
    if (!opts.clearLocal && leavingUserId) {
      try {
        await preserveAccountDataLocally(leavingUserId);
      } catch {
        // Best-effort: never block sign-out if storage fails.
      }
    }
    void persist(null, null);
    // The worker's cache holds this account's notification fallback lines and its
    // dedup ledger; both describe the account that is leaving. Cleared on every
    // sign-out — not just the wiping one — because the next user of this browser
    // may sign into a different account.
    clearWebNotificationCache();
    if (token) {
      await unregisterPush(token, { retryable: true }).catch(() => undefined);
    } else {
      void unregisterPush(null).catch(() => undefined);
    }
    if (opts.clearLocal) {
      try {
        // Cancel first: a native ring embeds the title and body it was scheduled
        // with, so the previous account's drug name would otherwise still appear when
        // it fires. Dropping the plan keys (rather than writing an empty plan) makes
        // the reschedule cancel every owned id and schedule nothing — and, unlike an
        // empty write, it leaves no "cleared @ now" claim behind if the wipe fails
        // partway through.
        resetMedPlanStorage();
        void reschedulePlanNotifications().catch(() => undefined);
        await clearAccountData();
      } catch {
        // Storage unavailable: nothing was kept locally in the first place.
      }
    }
    // Revoke server-side too. Fire-and-forget: the local session is already gone,
    // and a failure here must not leave the user stuck in a signed-in UI.
    if (token) await coreAuth.logout(token).catch(() => undefined);
  }, [persist, state.token]);

  return useMemo(
    () => ({
      user: state.user,
      token: state.token,
      restoring: state.restoring,
      isSignedIn: !!state.token && !!state.user,
      isDataUnlocked: !!state.token,
      signIn,
      register,
      adoptSession,
      signOut,
    }),
    [state, signIn, register, adoptSession, signOut],
  );
}
