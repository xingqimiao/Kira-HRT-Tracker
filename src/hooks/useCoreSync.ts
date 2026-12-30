import { initializePlanAnchorForSync } from '../utils/medPlan/planTimeSync';
import { deviceTimeZone } from '../../shared/timezone';
import { syncTimestamp } from '../utils/syncClock';
import { get as secureGet, set as secureSet, remove as secureRemove } from '../utils/security/secureStore';
/**
 * Two-way sync against the Application Core.
 *
 * The Core's `/api/records` holds structured records rather than an encrypted blob,
 * which is what keeps this hook small: there is no revision-CAS dance to perform,
 * because the Core enforces per-record optimistic locking server-side, so this hook can
 * simply "merge, then push".
 *
 * The merge itself is NOT reimplemented here: `mergeSyncStates` is the app's own
 * engine, and its tombstone and newest-wins rules were written against real bugs
 * (a delete resurrecting, two devices flip-flopping the backup). Running it here
 * keeps one implementation of those rules.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { readCoreState, restoreCoreState, syncWithCore, CoreSyncError, toLocalPayload } from '../services/coreSync';
import { identitiesOf, remoteDiffers } from '../services/recordDocs';
import { mergeSyncStates, fingerprintState, type ModeKey, type SyncState } from '../utils/backup/syncMerge';
import { normalizeSyncState } from '../utils/backup/syncMerge';
import { buildRestoreBackup, diffRestorePayloads, type RestoreDiff } from '../utils/backup/restoreDiff';
import { readAppSettings } from '../utils/appSettings';

/**
 * Which merge protocol a cursor was written under.
 *
 * 2 introduced the medication plan's clear marker. A cursor from before it may hold
 * an identity map claiming the account already has this device's plan, when in fact
 * the account's copy was emptied by the old bug — and the baseline is exactly what
 * stops that device from sending the plan again. Bumping the schema makes the first
 * sync after the update diff against the whole account once, which is what lets a
 * device that still holds the plan repair the cloud instead of leaving it empty for
 * every device that follows.
 */
const SYNC_SCHEMA = 2;

/**
 * The incremental-sync cursor: how far this device has read, and what it last pushed.
 *
 * `version` is the server's change watermark — the next read asks only for rows after
 * it, which is what replaces the full read on every poll. `identities` is the content
 * fingerprint of every record the last successful push acknowledged, and it is what
 * lets the push decide "what is missing" without holding the server's whole state.
 *
 * Stored per account. Losing it is survivable by design: a missing or unusable cursor
 * just means the next sync does a full read, which is what every device did before.
 */
interface SyncCursor {
  version: number;
  identities: Record<string, string>;
  /** 0/absent for a cursor written before `SYNC_SCHEMA` existed. */
  schema: number;
  /**
   * The account's restore epoch when this cursor was written.
   *
   * Absent on a cursor from before restores existed, which is the same as '0' — the
   * server itself treats a missing epoch as generation 0 until an account is restored.
   */
  restoreGeneration?: string;
}

/**
 * A cursor is only usable when every half is present.
 *
 * A version without a baseline would let the pull be a delta while the push still
 * compared against nothing — `{}` is the safe reading of "no baseline", and it makes
 * the push behave as a first sync.
 */
function readSyncCursor(key: string): SyncCursor | null {
  try {
    const raw = secureGet(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SyncCursor>;
    if (typeof parsed.version !== 'number' || !Number.isFinite(parsed.version)) return null;
    const identities = parsed.identities;
    if (!identities || typeof identities !== 'object' || Array.isArray(identities)) return null;
    const schema = typeof parsed.schema === 'number' && Number.isFinite(parsed.schema) ? parsed.schema : 0;
    const restoreGeneration = typeof parsed.restoreGeneration === 'string' ? parsed.restoreGeneration : undefined;
    return { version: parsed.version, identities: identities as Record<string, string>, schema, restoreGeneration };
  } catch {
    return null;
  }
}

function writeSyncCursor(key: string, cursor: SyncCursor): void {
  try {
    secureSet(key, JSON.stringify(cursor));
  } catch {
    // Storage full or unavailable. The next sync falls back to a full read rather
    // than pushing blind, because a missing cursor is the same as no baseline.
  }
}

export type CoreSyncStatus = 'off' | 'idle' | 'syncing' | 'synced' | 'error';

/** Why a "replace the cloud" import did or did not land. */
export type RestoreOutcome =
  | { ok: true }
  /** Not signed in, or a sync was mid-flight; nothing was sent. */
  | { ok: false; reason: 'unavailable' | 'busy' }
  /** Another device wrote since the read, or restored the account. Retry is meaningful. */
  | { ok: false; reason: 'conflict' }
  | { ok: false; reason: 'error' };

/** What the confirmation dialog needs before it lets anyone press the red button. */
export interface RestorePreview {
  diff: RestoreDiff;
  /** The account's current records, already serialised as an importable backup. */
  backup: string;
  syncVersion: number;
  restoreGeneration: string;
}

export interface CoreSyncState {
  status: CoreSyncStatus;
  lastSyncedAt: number | null;
  /** Increments whenever a sync applies remote changes from the cloud into local state. */
  remoteRevision: number;
  syncNow: () => Promise<void>;
  /**
   * Replace the account with `state` — the "overwrite the cloud" half of an import.
   *
   * The whole operation lives here rather than in the import screen because it has to be
   * serialised against ordinary syncs: a push that ran between the restore's read and its
   * commit would make the restore fail, and a merge that ran after it but before the local
   * state was replaced would upload the old cache back. `state` is written locally *after*
   * the server accepted it, so a failed restore leaves this device untouched.
   */
  restoreToCloud: (state: SyncState) => Promise<RestoreOutcome>;
  /**
   * Read the account and describe what replacing it with `state` would delete.
   *
   * A read, not a lock: the confirmation may sit on screen for a while, so the version
   * it reports is only a snapshot — `restoreToCloud` re-reads under its own guard and
   * the server refuses a stale write with a 409.
   */
  previewRestore: (state: SyncState, mode: ModeKey) => Promise<RestorePreview | null>;
  /**
   * The server refused the records because this account has no bound fallback
   * credential. True until a sync succeeds, and it is a state to act on — see
   * `BindCredentials` — rather than a failure to retry.
   */
  accountIncomplete: boolean;
  /**
   * Whether this deployment accepts a whole-account restore.
   *
   * Learned from the last read; false until then, and false for a server that predates
   * the field. The import screen uses it to hide "replace the cloud" instead of
   * offering a button that can only come back 403.
   */
  restoreAvailable: boolean;
  /** True once the current account has completed its initial cloud reconcile. */
  bootstrapped: boolean;
}

interface Options {
  token: string | null;
  userId: string | null;
  /** The user's preference. */
  enabled: boolean;
  /** True once the data layer holds this account's records — never sync before. */
  ready: boolean;
  /** Builds the payload to upload; called at fire time, never captured. */
  buildPayload: () => any;
  applyRemote: (state: SyncState, opts?: { replace?: boolean }) => void;
  /** Local data. Changes schedule a push; the values themselves are unused. */
  events: unknown;
  labResults: unknown;
  doseTemplates: unknown;
  /**
   * Journal entries and quick-dose buttons.
   *
   * Both are synced records, and both were missing from the change fingerprint — so
   * adding a journal entry on a device did nothing until some *other* record changed,
   * or the user pressed sync by hand. Listed here for the same reason as the rest:
   * the fingerprint is the only thing that arms the push.
   */
  journal: unknown;
  quickDoses: unknown;
  weight: unknown;
  pkParams: unknown;
  /** The medication plan scalar — included so a plan edit schedules a push. */
  medPlan: unknown;
  /** Changes when a file import updates the other mode's storage. */
  inactiveImportRevision: number;
  /** Account-scoped settings, same contract as the data above. */
  calibrationMethod: unknown;
  calibrationHistoryMode: unknown;
  calibrationRouteIsolation?: unknown;
  aaChartMode: unknown;
  /** The HRT start date, `YYYY-MM-DD` or '' — see useAppData. */
  hrtStartDate: unknown;
  /** The re-check intervals bag — see useAppData and `RecheckIntervals`. */
  recheckIntervals: unknown;
  /** The lab-scan OCR model tier — see `OcrModelTier`. */
  ocrModelTier: unknown;
  /** Opt-in advanced gel modeling — included so a toggle schedules a sync. */
  gelAdvanced: unknown;
  /** Global UI preferences tracked directly so sync triggers without waiting for post-render storage effects. */
  theme?: unknown;
  keyColor?: unknown;
  chartStyle?: unknown;
  readingDecimals?: unknown;
  hideAA?: unknown;
  mode?: unknown;
}

/** Absorb a burst of edits into one push, kept fast (1s) so quick records sync promptly. */
const PUSH_DEBOUNCE_MS = 1_000;

/** Exponential backoff retry delays on transient sync failures. */
const RETRY_DELAYS = [3_000, 8_000, 20_000, 60_000];

export const useCoreSync = ({
  token,
  userId,
  enabled,
  ready,
  buildPayload,
  applyRemote,
  events,
  labResults,
  doseTemplates,
  journal,
  quickDoses,
  weight,
  pkParams,
  medPlan,
  inactiveImportRevision,
  calibrationMethod,
  calibrationHistoryMode,
  calibrationRouteIsolation,
  aaChartMode,
  hrtStartDate,
  recheckIntervals,
  ocrModelTier,
  gelAdvanced,
  theme,
  keyColor,
  chartStyle,
  readingDecimals,
  hideAA,
  mode,
}: Options): CoreSyncState => {
  const [status, setStatus] = useState<CoreSyncStatus>('off');
  const [remoteRevision, setRemoteRevision] = useState(0);
  // Persisted per account: "last synced" is a fact about this device, and losing it
  // on reload made the sync card look like it had never run.
  const lastSyncKey = userId ? `hrt-last-sync-${userId}` : null;
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(() => {
    if (!userId) return null;
    try {
      const raw = secureGet(`hrt-last-sync-${userId}`);
      const value = raw ? Number(raw) : NaN;
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  });
  // Sticky in one direction only: cleared by a sync that gets through, so binding the
  // credential is what takes the gate down rather than a second server round trip.
  const [accountIncomplete, setAccountIncomplete] = useState(false);
  const [restoreAvailable, setRestoreAvailable] = useState(false);
  const [bootstrappedUserId, setBootstrappedUserId] = useState<string | null>(null);

  // Read at fire time rather than captured: a sync armed before a render must not
  // upload a payload built from state that render has since replaced.
  const buildPayloadRef = useRef(buildPayload);
  buildPayloadRef.current = buildPayload;
  const applyRemoteRef = useRef(applyRemote);
  applyRemoteRef.current = applyRemote;
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const activeRef = useRef(false);
  activeRef.current = !!token && !!userId && enabled && ready;

  /** Prevents overlapping syncs; a rerun requested mid-sync is coalesced. */
  const runningRef = useRef(false);
  /**
   * A restore owns the account while it runs.
   *
   * Ordinary syncs skip while this is set — they would otherwise read the account
   * mid-replacement or push the cache the replacement is about to discard.
   */
  const restoringRef = useRef(false);
  const rerunRef = useRef(false);
  const rerunForceRef = useRef(false);
  /**
   * Who is waiting on the coalesced rerun, so `syncNow` can await a real sync.
   *
   * Without this a caller that arrives mid-sync is told "done" before the sync it
   * asked for has even started — `BindCredentials` relied on that promise to decide
   * whether to take its gate down, and a bind that landed during a background sync
   * left the user staring at a blank form with a disabled button.
   */
  const rerunWaitersRef = useRef<Array<() => void>>([]);
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef(0);

  /**
   * Fingerprint of the payload last pushed or pulled. A change whose fingerprint
   * matches is skipped — without it, applying a pull would schedule a push of
   * exactly what was just pulled, and the two would ping-pong.
   */
  const lastSeenRef = useRef<string | null>(null);
  /** Cleared on account switch: never push this device's data over a state it has not read. */
  const bootstrappedForRef = useRef<string | null>(null);

  /**
   * Which account the in-flight run belongs to, bumped whenever the account changes.
   *
   * A sync takes several round trips, and someone can sign out and into another
   * account while one is in flight. The token is captured when the run starts, but
   * `buildPayloadRef`/`applyRemoteRef` are read *after* the network returns — by then
   * they belong to the new account. That mixed one account's records into another's:
   * the merge combined A's remote state with B's local payload, and the upload went
   * out under A's token carrying B's records.
   *
   * Every await below is followed by a check against this counter, so a run whose
   * account has moved on abandons its result instead of writing it. A counter rather
   * than the user id, because signing out and back into the *same* account must also
   * invalidate: that reloads the data underneath the run just as much.
   */
  const generationRef = useRef(0);

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  /** Record a completed sync in state and on disk, so a reload keeps the time. */
  const markSynced = useCallback(() => {
    const now = Date.now();
    setLastSyncedAt(now);
    if (!lastSyncKey) return;
    try {
      secureSet(lastSyncKey, String(now));
    } catch {
      // Private mode / storage disabled: the in-memory value is still correct.
    }
  }, [lastSyncKey]);

  // Account switch: show that account's own last sync, not the previous one's.
  useEffect(() => {
    if (!lastSyncKey) {
      setLastSyncedAt(null);
      return;
    }
    try {
      const raw = secureGet(lastSyncKey);
      const value = raw ? Number(raw) : NaN;
      setLastSyncedAt(Number.isFinite(value) ? value : null);
    } catch {
      setLastSyncedAt(null);
    }
  }, [lastSyncKey]);

  // Drop everything an in-flight run left armed as soon as the account changes.
  useEffect(() => {
    generationRef.current += 1;
    lastSeenRef.current = null;
    bootstrappedForRef.current = null;
    setBootstrappedUserId(null);
    retryCountRef.current = 0;
    rerunRef.current = false;
    rerunForceRef.current = false;
    const waiters = rerunWaitersRef.current;
    rerunWaitersRef.current = [];
    for (const release of waiters) release();
    // A capability belongs to the account that reported it, not the one before it.
    setRestoreAvailable(false);
    clearRetry();
    if (pushTimerRef.current) {
      clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
  }, [token, userId, clearRetry]);

  const run = useCallback(async (force = false): Promise<void> => {
    const authToken = tokenRef.current;
    const account = userId;
    // A manual "sync now" is a user action, so it works even when the automatic
    // sync preference is off. Background paths still require the preference.
    if (!authToken || !userId || !ready || (!enabled && !force)) return;
    // A restore is replacing the account; merging against it now would fight it.
    if (restoringRef.current) return;

    if (runningRef.current) {
      // A sync is already in flight. Ask for a rerun and hand the caller a promise
      // that settles only when *a* sync finishes after this point, so "syncNow
      // resolved" really means "a sync completed", not "someone else's was running".
      rerunRef.current = true;
      if (force) rerunForceRef.current = true;
      await new Promise<void>((resolve) => rerunWaitersRef.current.push(resolve));
      return;
    }
    runningRef.current = true;
    setStatus('syncing');

    // The account this run is for. Every await below re-checks it, and a step whose
    // account has moved on stops rather than writing one account's data into another's.
    const myGeneration = generationRef.current;
    const stillMine = () => generationRef.current === myGeneration && tokenRef.current === authToken;
    // Outside the `try`: the restore-conflict handler below has to rewrite it, and it
    // is the same key the successful path advances.
    const cursorKey = `hrt-sync-cursor-${account}`;

    try {
      // Read first, always. Pushing without looking would overwrite whatever
      // another device wrote since this one last synced.
      //
      // With a stored cursor this is a *delta*: the server returns only rows stamped
      // after the watermark, so a poll that finds nothing costs a few hundred bytes
      // instead of the whole history. The push then compares against the identities
      // the last successful push acknowledged, rather than against a full read.
      let cursor = readSyncCursor(cursorKey);
      // A cursor from an older merge protocol cannot be trusted to describe what the
      // account holds (see `SYNC_SCHEMA`). Dropping it forces a full read and, because
      // the baseline goes with it, one diff-against-the-account push — the repair.
      let repair = false;
      if (cursor && cursor.schema !== SYNC_SCHEMA) {
        cursor = null;
        repair = true;
      }
      let read = await readCoreState(authToken, cursor ? { since: cursor.version } : {});
      // Checked before building the local half, because that is the other side of the
      // crossover: `buildPayloadRef.current` now belongs to whoever is signed in, so
      // merging it against the old account's remote state is the bug itself.
      if (!stillMine()) return;

      // The server's version went backwards — a restore from backup, or an account
      // re-created under the same id. The cursor no longer describes this history, so
      // throw it away and read the account whole; a stale watermark would otherwise
      // skip every row written before it.
      if (cursor && read.syncVersion < cursor.version) {
        cursor = null;
        read = await readCoreState(authToken);
        if (!stillMine()) return;
      }
      // A capability, not data: the import screen hides "replace the cloud" when the
      // deployment has not enabled it, so the option is never offered and then refused.
      setRestoreAvailable(read.restoreEnabled);
      const remoteState = read.payload;

      // The account was restored from a backup since this device last looked. Its cache
      // describes a history that no longer exists, so merging would treat every record
      // it holds as missing from the account and upload it again — undoing the restore.
      // The account is adopted whole instead, epoch included; this is the read-time half
      // of the protection whose write-time half is the server's epoch check.
      if (cursor && (cursor.restoreGeneration ?? '0') !== read.restoreGeneration) {
        if (!stillMine()) return;
        const adopted = normalizeSyncState(remoteState);
        applyRemoteRef.current(adopted, { replace: true });
        setRemoteRevision((n) => n + 1);
        writeSyncCursor(cursorKey, {
          version: read.syncVersion,
          identities: identitiesOf(toLocalPayload(adopted)),
          schema: SYNC_SCHEMA,
          restoreGeneration: read.restoreGeneration,
        });
        lastSeenRef.current = fingerprintState(adopted);
        bootstrappedForRef.current = account;
        setBootstrappedUserId(account);
        markSynced();
        setAccountIncomplete(false);
        setStatus('synced');
        retryCountRef.current = 0;
        clearRetry();
        return;
      }

      const remote = normalizeSyncState(remoteState);
      const local = normalizeSyncState(buildPayloadRef.current());

      const merged = mergeSyncStates(local, remote);
      const zone = deviceTimeZone();
      const state = merged.merged;
      const timezoneChanged = state.appSettings?.last_known_timezone !== zone;
      if (timezoneChanged) {
        state.appSettings = { ...state.appSettings, last_known_timezone: zone };
        state.appSettingsUpdatedAt = Math.max(syncTimestamp(), state.appSettingsUpdatedAt + 1);
      }
      const plansChanged = initializePlanAnchorForSync(state);

      // Apply only when the merge actually changed this device's picture, so a
      // no-op sync does not rewrite every storage key.
      if (merged.localChanged || plansChanged || timezoneChanged) {
        if (!stillMine()) return;
        applyRemoteRef.current(merged.merged);
        if (merged.localChanged) {
          setRemoteRevision((n) => n + 1);
        }
      }

      // The read's watermark is about reads, not writes: storing it here is safe even
      // if the push below fails, because the rows it covers have already been merged
      // into local state. The identity map is only advanced after a push lands.
      if (cursor) {
        writeSyncCursor(cursorKey, {
          ...cursor,
          version: read.syncVersion,
          schema: SYNC_SCHEMA,
          // Learned on every read, so a device finds out about a restore the first time
          // it reads — before it tries to write anything.
          restoreGeneration: read.restoreGeneration,
        });
      } else {
        writeSyncCursor(cursorKey, {
          version: read.syncVersion,
          identities: {},
          schema: SYNC_SCHEMA,
          restoreGeneration: read.restoreGeneration,
        });
      }
      const baseline = cursor?.identities;

      // The merged picture, computed before the "nothing to send" check because that
      // check now also has to answer "is the account holding something else?".
      const mergedPayload = toLocalPayload(merged.merged);
      // A record the read mentioned whose copy differs from what this device holds —
      // and which this device has not changed itself — means the server is behind, and
      // the delta baseline would keep it that way. Comparing against the read rather
      // than the whole state is what makes this cheap on a delta: only the rows the
      // read actually returned are evidence.
      const remoteDisagrees = !repair && !!baseline && remoteDiffers(mergedPayload, remoteState, baseline);

      // Nothing to send when the merged picture is the one the server already
      // acknowledged. The read above runs every time, so a change made on another
      // device is still found; what this skips is the *write*, which every open,
      // every sign-in and every manual tap was paying for a state the server already
      // had. It is also what makes "sync now" safe to press repeatedly: the pull
      // still happens, the write does not.
      const seen = fingerprintState(merged.merged);
      if (seen === lastSeenRef.current && !repair && !remoteDisagrees) {
        if (!stillMine()) return;
        // Nothing to send, so this device's picture is already what the server holds —
        // with no baseline yet, adopt it now. Safe because there was nothing
        // outstanding: a write that was pending would have changed `seen`.
        writeSyncCursor(cursorKey, {
          version: read.syncVersion,
          identities: baseline ?? identitiesOf(mergedPayload),
          schema: SYNC_SCHEMA,
          restoreGeneration: read.restoreGeneration,
        });
        bootstrappedForRef.current = account;
        setBootstrappedUserId(account);
        markSynced();
        setAccountIncomplete(false);
        setStatus('synced');
        retryCountRef.current = 0;
        clearRetry();
        return;
      }

      // `known` is the identity baseline: with it the client sends only records whose
      // content it changed, and does not need the server's whole state to work that
      // out. Without it (first sync on this device) `syncWithCore` falls back to
      // comparing against `remote`, which is then a full read.
      //
      // A repair deliberately drops the baseline, and a delta read cannot stand in for
      // the full state it compares against — so the repair pays for one whole read and
      // sends only the records that actually differ.
      let pushRemote = remoteState;
      let pushKnown = baseline;
      if (remoteDisagrees) {
        pushRemote = (await readCoreState(authToken)).payload;
        if (!stillMine()) return;
        pushKnown = undefined;
      }
      const pushed = await syncWithCore(authToken, mergedPayload, {
        updateExisting: true,
        remote: pushRemote,
        known: pushKnown,
        restoreGeneration: read.restoreGeneration,
      });


      // The upload went out under `authToken`, so it cannot have landed on another
      // account — but the response's bookkeeping describes *this* run, and the state
      // it would update (lastSeen, bootstrapped, the status pill) now belongs to
      // someone else. Dropped rather than applied.
      if (!stillMine()) return;

      // Surface records the server refused rather than reporting a clean sync.
      const rejected =
        (pushed.summary?.eventsRejected.length ?? 0) + (pushed.summary?.labsRejected.length ?? 0);

      if (rejected > 0) {
        // Do not update lastSeenRef or lastSyncedAt on rejection, so next attempt can retry
        setStatus('error');
        scheduleRetry();
        return;
      }

      lastSeenRef.current = seen;
      // The push landed, so this device's picture is what the server now holds: that
      // is the baseline the next delta compares against. Written only here — a failed
      // or refused push must leave the old baseline, or the records it never landed
      // would be considered sent and never retried.
      writeSyncCursor(cursorKey, {
        version: read.syncVersion,
        identities: identitiesOf(mergedPayload),
        schema: SYNC_SCHEMA,
        restoreGeneration: read.restoreGeneration,
      });
      bootstrappedForRef.current = account;
      setBootstrappedUserId(account);
      markSynced();
      setAccountIncomplete(false);
      setStatus('synced');
      retryCountRef.current = 0;
      clearRetry();
    } catch (error) {
      console.warn('[sync] sync failed:', error);

      // The account was replaced from a backup on another device, and this one still
      // holds the old epoch. Retrying with the same cache is exactly what must not
      // happen: the merge would re-upload the records the restore removed. The account
      // as it now stands is authoritative, so this device adopts it whole — records,
      // tombstones and epoch — and its next push starts from that state.
      if (error instanceof CoreSyncError && error.restoreConflict) {
        try {
          const read = await readCoreState(authToken);
          if (!stillMine()) return;
          const adopted = normalizeSyncState(read.payload);
          applyRemoteRef.current(adopted, { replace: true });
          setRemoteRevision((n) => n + 1);
          writeSyncCursor(cursorKey, {
            version: read.syncVersion,
            identities: identitiesOf(toLocalPayload(adopted)),
            schema: SYNC_SCHEMA,
            restoreGeneration: read.restoreGeneration,
          });
          lastSeenRef.current = fingerprintState(adopted);
          bootstrappedForRef.current = account;
          setBootstrappedUserId(account);
          markSynced();
          setAccountIncomplete(false);
          setStatus('synced');
          retryCountRef.current = 0;
          clearRetry();
          return;
        } catch (recovery) {
          // The read failed too (offline, locked). Fall through to the ordinary retry,
          // which re-reads before writing — the epoch is learned there.
          console.warn('[sync] could not adopt the restored account:', recovery);
        }
      }

      const isLocked = error instanceof CoreSyncError && error.locked;
      const isIncomplete = error instanceof CoreSyncError && error.accountIncomplete;
      setStatus(isLocked ? 'idle' : 'error');
      setAccountIncomplete(isIncomplete);
      if (!isLocked && !isIncomplete) {
        scheduleRetry();
      } else {
        clearRetry();
      }
    } finally {
      runningRef.current = false;
      // Reruns are driven by a loop rather than by a recursive call, so a caller that
      // arrives *during* a rerun joins the same release point instead of nesting a
      // third level of finally blocks that each try to settle the waiter list.
      while (rerunRef.current && stillMine()) {
        const nextForce = force || rerunForceRef.current;
        rerunRef.current = false;
        rerunForceRef.current = false;
        await run(nextForce);
      }
      // Released once no rerun is outstanding: a caller that arrived mid-sync now sees
      // the outcome of a sync that actually happened, rather than of the one it missed.
      const waiters = rerunWaitersRef.current;
      rerunWaitersRef.current = [];
      for (const release of waiters) release();
    }
  }, [clearRetry, userId, enabled, ready, markSynced]);

  const scheduleRetry = useCallback(() => {
    clearRetry();
    if (!activeRef.current) return;
    const delay = RETRY_DELAYS[Math.min(retryCountRef.current, RETRY_DELAYS.length - 1)];
    retryCountRef.current += 1;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void run();
    }, delay);
  }, [clearRetry, run]);

  // Initial reconcile whenever the account, the toggle, or readiness changes.
  useEffect(() => {
    if (!activeRef.current) {
      setStatus('off');
      // No account in force, so nothing is refused. Left set, this would greet the next
      // sign-in — a different account — with the previous one's gate.
      setAccountIncomplete(false);
      lastSeenRef.current = null;
      bootstrappedForRef.current = null;
      clearRetry();
      retryCountRef.current = 0;
      return;
    }
    if (bootstrappedForRef.current === userId) return;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, userId, enabled, ready]);

  // Local edits: debounce, then push. Skipped until the first reconcile, so this
  // device never uploads over a state it has not read.
  //
  // The app-only settings are read from storage here rather than passed in: they
  // live in four separate contexts and none of them would be re-read by a change
  // to `events`. `readAppSettings` returns the same values until one of them
  // actually changes, which is what makes it a usable dependency.
  const localFingerprint = JSON.stringify([
    events, labResults, doseTemplates, journal, quickDoses, weight, pkParams, medPlan, inactiveImportRevision,
    readAppSettings(), calibrationMethod, calibrationHistoryMode, calibrationRouteIsolation,
    aaChartMode, hrtStartDate, recheckIntervals, ocrModelTier, gelAdvanced,
    theme, keyColor, chartStyle, readingDecimals, hideAA, mode,
  ]);
  useEffect(() => {
    if (!activeRef.current) return;
    if (bootstrappedForRef.current !== userId) return;
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    pushTimerRef.current = setTimeout(() => {
      pushTimerRef.current = null;
      void run();
    }, PUSH_DEBOUNCE_MS);
    return () => {
      if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localFingerprint, userId]);

  // Foreground & network recovery, and pagehide/visibilitychange flush
  useEffect(() => {
    const handleForeground = () => {
      if (!activeRef.current) return;
      if (typeof document !== 'undefined' && !document.hidden && (typeof navigator === 'undefined' || navigator.onLine)) {
        clearRetry();
        void run();
      }
    };
    const flushPending = () => {
      if (!activeRef.current) return;
      if (pushTimerRef.current) {
        clearTimeout(pushTimerRef.current);
        pushTimerRef.current = null;
        void run();
      }
    };
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        flushPending();
      } else {
        handleForeground();
      }
    };
    window.addEventListener('online', handleForeground);
    window.addEventListener('focus', handleForeground);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('hrt-timezone-changed', handleVisibility);
    window.addEventListener('pagehide', flushPending);
    window.addEventListener('beforeunload', flushPending);
    return () => {
      window.removeEventListener('online', handleForeground);
      window.removeEventListener('focus', handleForeground);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('hrt-timezone-changed', handleVisibility);
      window.removeEventListener('pagehide', flushPending);
      window.removeEventListener('beforeunload', flushPending);
    };
  }, [clearRetry, run]);

  // A closed tab must not leave a push or retry armed.
  useEffect(() => () => {
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
  }, []);

  const previewRestore = useCallback(async (state: SyncState, mode: ModeKey): Promise<RestorePreview | null> => {
    const authToken = tokenRef.current;
    const account = userId;
    if (!authToken || !account || !ready) return null;
    try {
      const read = await readCoreState(authToken);
      if (tokenRef.current !== authToken) return null;
      const cloud = normalizeSyncState(read.payload);
      const incoming = normalizeSyncState(state);
      return {
        diff: diffRestorePayloads(toLocalPayload(cloud), toLocalPayload(incoming), read.syncVersion),
        backup: buildRestoreBackup(cloud, mode),
        syncVersion: read.syncVersion,
        restoreGeneration: read.restoreGeneration,
      };
    } catch {
      return null;
    }
  }, [ready, userId]);

  const restoreToCloud = useCallback(async (state: SyncState): Promise<RestoreOutcome> => {
    const authToken = tokenRef.current;
    const account = userId;
    if (!authToken || !account || !ready) return { ok: false, reason: 'unavailable' };

    // Let a sync that is already in flight finish, so the read below is not racing a
    // push. A run that starts after this point sees `restoringRef` and stands down.
    if (runningRef.current) {
      await new Promise<void>((resolve) => rerunWaitersRef.current.push(resolve));
    }
    if (runningRef.current) return { ok: false, reason: 'busy' };

    const myGeneration = generationRef.current;
    const stillMine = () => generationRef.current === myGeneration && tokenRef.current === authToken;

    restoringRef.current = true;
    setStatus('syncing');
    try {
      const next = normalizeSyncState(state);
      const read = await readCoreState(authToken);
      if (!stillMine()) return { ok: false, reason: 'error' };
      const payload = toLocalPayload(next);
      const restored = await restoreCoreState(authToken, payload, read.syncVersion, {
        restoreGeneration: read.restoreGeneration,
      });
      if (!stillMine()) return { ok: false, reason: 'error' };

      // The server has the snapshot; only now may this device replace what it shows, so a
      // failed restore leaves the local data exactly as it was.
      applyRemoteRef.current(next, { replace: true });
      writeSyncCursor(`hrt-sync-cursor-${account}`, {
        version: restored.syncVersion,
        identities: identitiesOf(payload),
        schema: SYNC_SCHEMA,
        restoreGeneration: restored.restoreGeneration,
      });
      lastSeenRef.current = fingerprintState(next);
      bootstrappedForRef.current = account;
      setBootstrappedUserId(account);
      markSynced();
      setAccountIncomplete(false);
      setStatus('synced');
      retryCountRef.current = 0;
      clearRetry();
      return { ok: true };
    } catch (error) {
      console.warn('[sync] restore failed:', error);
      const cursorKey = `hrt-sync-cursor-${account}`;

      // The account was restored elsewhere between this device's read and its write. Its
      // epoch is the one to adopt: keeping this device's cache would undo that restore.
      if (error instanceof CoreSyncError && error.restoreConflict) {
        try {
          const fresh = await readCoreState(authToken);
          if (!stillMine()) return { ok: false, reason: 'error' };
          const adopted = normalizeSyncState(fresh.payload);
          applyRemoteRef.current(adopted, { replace: true });
          setRemoteRevision((n) => n + 1);
          writeSyncCursor(cursorKey, {
            version: fresh.syncVersion,
            identities: identitiesOf(toLocalPayload(adopted)),
            schema: SYNC_SCHEMA,
            restoreGeneration: fresh.restoreGeneration,
          });
          lastSeenRef.current = fingerprintState(adopted);
          markSynced();
          setStatus('synced');
        } catch {
          // Offline too; the retry path re-reads before it writes.
          setStatus('error');
        }
        return { ok: false, reason: 'conflict' };
      }

      // Another ordinary write landed since the read. Drop the identity baseline so the
      // next sync compares against the whole account instead of pushing a stale delta.
      if (error instanceof CoreSyncError && error.status === 409) {
        try {
          const fresh = await readCoreState(authToken);
          if (stillMine()) {
            writeSyncCursor(cursorKey, {
              version: fresh.syncVersion,
              identities: {},
              schema: SYNC_SCHEMA,
              restoreGeneration: fresh.restoreGeneration,
            });
            lastSeenRef.current = null;
          }
        } catch {
          // Offline; a failed cursor is survivable (the next sync does a full read).
        }
        setStatus('idle');
        return { ok: false, reason: 'conflict' };
      }

      setStatus('error');
      return { ok: false, reason: 'error' };
    } finally {
      restoringRef.current = false;
    }
  }, [clearRetry, markSynced, ready, userId]);

  const syncNow = useCallback(async (): Promise<void> => {
    clearRetry();
    retryCountRef.current = 0;
    // Clear lastSeenRef to force a real sync check with the server,
    // eliminating false 'synced' statuses after a previous failure.
    lastSeenRef.current = null;
    await run(true);
  }, [clearRetry, run]);

  return {
    status,
    lastSyncedAt,
    remoteRevision,
    syncNow,
    accountIncomplete,
    restoreAvailable,
    bootstrapped: !!userId && bootstrappedUserId === userId,
    restoreToCloud,
    previewRestore,
  };
};
