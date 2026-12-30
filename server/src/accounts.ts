/**
 * Accounts facade: identity, credentials, agent tokens, OAuth flows, and account settings.
 *
 * Implementations are organized by reason-to-change under `server/src/accounts/`:
 *   - `crypto.ts`   — types, password/token hashing, DEK key material & audit logging
 *   - `identity.ts` — registration, unlock/lockout, key rotation, credential binding, deletion
 *   - `tokens.ts`   — durable `hrt_` agent API tokens
 *   - `oauth.ts`    — X and Google OAuth authorization, callbacks, and link management
 *   - `settings.ts` — account settings & sealed preference folding
 */
import { recordAuthEvent } from './accounts/crypto.ts';
import * as identity from './accounts/identity.ts';
import * as tokens from './accounts/tokens.ts';
import * as oauth from './accounts/oauth.ts';
import * as accountSettings from './accounts/settings.ts';

export {
  verifyPassword,
  hashPassword,
  hashToken,
  isComplete,
  loadUser,
  validatePassword,
  validateUsername,
  type AccountRow,
  type RegistrationResult,
  type UnlockedAccount,
} from './accounts/crypto.ts';

export const AccountService = {
  // Core identity & credentials
  register: identity.register,
  unlock: identity.unlock,
  noteFailedUnlock: identity.noteFailedUnlock,
  resolveApiContext: identity.resolveApiContext,
  resolveContextForUser: identity.resolveContextForUser,
  lock: identity.lock,
  changePassword: identity.changePassword,
  rotateKeys: identity.rotateKeys,
  hasBoundCredentials: identity.hasBoundCredentials,
  deleteAccount: identity.deleteAccount,
  bindCredentials: identity.bindCredentials,

  // Agent tokens
  mintApiToken: tokens.mintApiToken,
  listApiTokens: tokens.listApiTokens,
  renameApiToken: tokens.renameApiToken,
  revokeApiToken: tokens.revokeApiToken,
  resolveApiToken: tokens.resolveApiToken,

  // OAuth providers & link overview
  xLoginAvailable: oauth.xLoginAvailable,
  startXAuthorization: oauth.startXAuthorization,
  completeXCallback: oauth.completeXCallback,
  startGoogleAuthorization: oauth.startGoogleAuthorization,
  completeGoogleCallback: oauth.completeGoogleCallback,
  createAccountFromX: oauth.createAccountFromX,
  createAccountFromOAuth: oauth.createAccountFromOAuth,
  completeProviderSignIn: oauth.completeProviderSignIn,
  hasPendingOAuthRegistration: oauth.hasPendingOAuthRegistration,
  completePendingOAuthRegistration: oauth.completePendingOAuthRegistration,
  loginMethodsFor: oauth.loginMethodsFor,
  unlinkProvider: oauth.unlinkProvider,
  unlinkX: oauth.unlinkX,
  listXLinks: oauth.listXLinks,
  listOAuthLinks: oauth.listOAuthLinks,
  loginOverview: oauth.loginOverview,

  // Shared audit & settings
  recordAuthEvent,
  observeDeviceTimezone: accountSettings.observeDeviceTimezone,
  forgetDeviceTimezone: accountSettings.forgetDeviceTimezone,
  getSettings: accountSettings.getSettings,
  updateSettings: accountSettings.updateSettings,
};
