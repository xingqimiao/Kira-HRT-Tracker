import React, { useState } from 'react';
import Icon from '../components/Icon';
import { AlertTriangle, ShieldCheck } from '../icons';
import { Progress } from '../ui';

import { coreAuth, CoreAuthError } from '../services/coreAuth';
import type { CoreSession } from '../hooks/useCoreSession';
import { useTranslation } from '../contexts/LanguageContext';

/**
 * Bind a fallback account name and password.
 *
 * The server refuses every record for an account whose only way in is X or Google, with
 * a 403 `account_incomplete`. This is the screen that answers it. The session is valid —
 * it is the credential this call is made with — so nothing here signs anyone out;
 * signing out would destroy the one thing that can fix the account.
 *
 * It is also reachable on purpose rather than only when refused: `/auth/login-methods`
 * reports `recovery_risk` while an account has no password, and the account page offers
 * this screen from there, before a provider ban has to teach the lesson.
 */

interface BindCredentialsProps {
  session: CoreSession;
  /** Called once the credential is bound, so the app can try the records again. */
  onDone: () => void | Promise<void>;
}

/** The server's own rule, mirrored so a bad name is refused before it is sent. */
const USERNAME = /^[A-Za-z0-9_-]{3,30}$/;
const PASSWORD_MIN = 8;

const BindCredentials: React.FC<BindCredentialsProps> = ({ session, onDone }) => {
  const { t } = useTranslation();
  // The provider derived a name at signup, so the field starts from it: it is a
  // legitimate choice and typing it again is a step with no purpose.
  const [username, setUsername] = useState(session.user?.username ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  // Kept apart from the form-level error because it belongs against the field it is
  // about: a taken name is something to change, not a failure of the whole action.
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  const token = session.token;
  const ready = USERNAME.test(username) && password.length >= PASSWORD_MIN;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !token || !ready) return;
    setBusy(true);
    setError(null);
    setUsernameError(null);
    try {
      const bound = await coreAuth.bindCredentials(token, username, password);
      // The name is free text and the server is the one that settles it, so the session
      // takes the answer: the account page reads its "signed in as" from there, and a
      // rename that only happened server-side would be invisible until the next reload.
      if (session.user) await session.adoptSession(token, session.user.userId, bound.username);
      setPassword('');
      setLeaving(true);
      await new Promise((r) => setTimeout(r, 240));
      await onDone();
    } catch (err) {
      if (err instanceof CoreAuthError && err.kind === 'username_taken') {
        setUsernameError(t('core.bind.taken'));
      } else if (err instanceof CoreAuthError && err.kind === 'rate_limited') {
        setError(t('core.err.rate_limited'));
      } else if (err instanceof CoreAuthError && err.kind === 'unavailable') {
        setError(t('core.err.unavailable'));
      } else {
        setError(err instanceof CoreAuthError ? err.message : t('core.err.generic'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="pg flex min-h-[100dvh] items-center justify-center p-6"
      style={{ background: 'var(--bg)' }}
    >
      <div
        className="m3e-rise w-full max-w-[420px]"
        style={{
          background: 'var(--sch)',
          borderRadius: 28,
          padding: '28px 24px',
          opacity: leaving ? 0 : 1,
          transform: leaving ? 'translateY(-10px) scale(0.97)' : 'none',
          transition: 'opacity 220ms var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)), transform 220ms var(--ease-standard, cubic-bezier(0.2, 0, 0, 1))',
        }}
      >
        <header className="mb-6 flex flex-col items-center text-center gap-3">
          <div
            style={{
              width: 56,
              height: 56,
              borderRadius: 20,
              background: 'var(--pric)',
              color: 'var(--onpric)',
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <Icon icon={ShieldCheck} size={26} />
          </div>
          <div className="flex flex-col gap-1.5">
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 800, color: 'var(--on)' }}>
              {t('core.bind.title')}
            </h1>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--var)' }}>
              {t('core.bind.why')}
            </p>
          </div>
        </header>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="bind-username"
              style={{ fontSize: 13, fontWeight: 700, color: 'var(--var)', paddingLeft: 4 }}
            >
              {t('core.username')}
            </label>
            <input
              id="bind-username"
              className="input-base"
              style={{ background: 'var(--bg)' }}
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                setUsernameError(null);
              }}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              required
              minLength={3}
              maxLength={30}
              autoFocus
              aria-invalid={usernameError ? true : undefined}
            />
            {usernameError && (
              <p className="text-xs flex items-start gap-1.5 text-[var(--color-m3-error)]" role="alert">
                <Icon icon={AlertTriangle} size={13} className="mt-0.5 shrink-0" />
                <span>{usernameError}</span>
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="bind-password"
              style={{ fontSize: 13, fontWeight: 700, color: 'var(--var)', paddingLeft: 4 }}
            >
              {t('core.password')}
            </label>
            <input
              id="bind-password"
              type="password"
              className="input-base"
              style={{ background: 'var(--bg)' }}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              required
              minLength={PASSWORD_MIN}
            />
            <p style={{ margin: 0, fontSize: 12, color: 'var(--var)', paddingLeft: 4 }}>
              {t('core.pw.new_hint')}
            </p>
          </div>

          {error && (
            <p className="text-xs flex items-start gap-1.5 text-[var(--color-m3-error)]" role="alert">
              <Icon icon={AlertTriangle} size={13} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </p>
          )}

          <div className="mt-2 flex flex-col gap-2.5">
            <button
              type="submit"
              disabled={busy || !ready}
              className="btn w-full"
              style={{ height: 50, borderRadius: 25, opacity: busy || !ready ? 0.5 : 1 }}
            >
              {busy && <Progress size={16} />}
              {t('core.bind.action')}
            </button>
            <button
              type="button"
              onClick={() => void session.signOut()}
              className="btn t w-full"
              style={{ height: 46, borderRadius: 23 }}
            >
              {t('core.acct.sign_out')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default BindCredentials;
