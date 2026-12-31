-- Application Core schema.
--
-- Two deliberate choices worth knowing before reading the tables:
--
-- 1. Health records are stored as ciphertext. A `records` row holds one sealed
--    AES-256-GCM payload; only `user_id`, `taken_at` and `category` are readable, so
--    the timeline can be ordered and paged without decrypting every row. That rules
--    out SQL-level reporting or analytics over doses — a cost accepted on purpose.
--
--    Each payload is sealed under its own account's DEK, not one deployment-wide key,
--    so a single leaked account key opens one history rather than the whole table.
--    Every stored row carries the `v2:` tag; the untagged form an older deployment
--    wrote is refused on read. See the records section below.
--
--    Do not read that as "the operator cannot see the data", which is what an earlier
--    version of this comment implied. The server decrypts on read, and every account's
--    DEK is *also* wrapped under `SERVER_DEK_KEY`, so it can be opened with no live
--    unlock at all. The honest bound is narrower: a stolen database dump is unreadable
--    on its own. See `payloadCrypto.ts` and `docs/auth-design.md` §5.
--
-- 2. Loose JSON is a `jsonb` column, not shredded into columns. The domain model
--    in logic.ts (`DoseEvent.extras` varies per route and ester) is already
--    shaped that way, and mirroring it in DDL would mean a migration per PK
--    field. Row-level columns are reserved for what the server must query,
--    index, or enforce uniqueness on.

-- This file is applied as one implicit transaction, so a failed statement rolls back
-- every earlier one and a migration can never leave half a schema. The lock timeout
-- turns "waiting behind a long query at boot" into a fast, loud failure; the
-- statement timeout bounds a pathological rewrite. Both are reset at the end so
-- they cannot leak onto a pooled connection (a rollback reverts them regardless).
SET lock_timeout = '5s';
SET statement_timeout = '120s';

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------
-- `wrapped_dek` is the user's data key, encrypted under a key derived from their
-- password. The server can store it and hand it back; it cannot open it. A null
-- value means an account created before it had a key and cannot store records
-- until a password is set.
-- Authentication shape, and the reason for each nullable column:
--
--   `password_hash` is NULLABLE because an account can be created through X
--   OAuth. Such an account is deliberately *not usable* until a password is set:
--   the data key is wrapped under a password-derived key, so with no password
--   there is no key and no records can be written. `password_set_at` records that
--   transition, and an X-created account cannot read or write anything until it
--   is set. That is the whole answer to "what if the X account gets banned" —
--   losing X costs the convenience of one login button, never the data.
--
--   `failed_unlocks` counts failures until `failed_unlock_window_expires_at`;
--   `locked_until` is the separate cooldown once the threshold is reached.
--
--   There is no second factor. TOTP and its recovery codes were removed, and the
--   three columns and the `totp_backup_codes` table that held them are dropped
--   below rather than left to rot: nothing reads them, and a sealed secret whose
--   key (`TOTP_ENC_KEY`) is no longer required by the environment is unreadable
--   anyway.
CREATE TABLE IF NOT EXISTS users (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The login identifier: a self-chosen account name, NOT an email address.
    --
    -- Required for an account that signs in with a password. An account created
    -- through X or Google is still given one at signup (generated from the handle, so
    -- it has something to show and can be renamed later) — see the note on
    -- `password_hash` below for why a social-only account is never left unusable.
    --
    -- There is no verification mail and no address-recovery flow by design: nothing
    -- here should let a mail provider become the gate on someone's medication history.
    -- 64 is the storage ceiling; the application is stricter (3–30, letters, digits,
    -- underscore, hyphen), and both exist so the database cannot hold a name no
    -- validation would ever have produced.
    username            varchar(64) NOT NULL UNIQUE,
    display_name        text,
    password_hash       text,
    password_set_at     timestamptz,
    wrapped_dek         jsonb,
    failed_unlocks      integer NOT NULL DEFAULT 0,
    locked_until        timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    failed_unlock_window_expires_at timestamptz
);

-- Bring a database created by an earlier revision up to the shape above.
-- `CREATE TABLE IF NOT EXISTS` cannot add columns to a table that already exists,
-- so an already-migrated development database would otherwise keep the old shape
-- and fail at runtime instead of at migration time. Each line is a no-op when the
-- column is already present.
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name       text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set_at    timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_unlocks     integer NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until       timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_unlock_window_expires_at timestamptz;
-- Password became optional for X-created accounts.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

-- Second factor removal. Deliberately a DROP and not a "leave it, it is harmless":
-- three nullable columns nobody reads are exactly the kind of residue that a later
-- revision starts writing to again, and `totp_secret_sealed` is ciphertext whose key
-- is no longer a required variable, so it can never be read even if something wanted
-- to. `DROP COLUMN IF EXISTS` keeps this file re-runnable.
ALTER TABLE users DROP COLUMN IF EXISTS totp_secret_sealed;
ALTER TABLE users DROP COLUMN IF EXISTS totp_enabled_at;
ALTER TABLE users DROP COLUMN IF EXISTS totp_last_step;
DROP TABLE IF EXISTS totp_backup_codes;

-- `username` is the login identifier, so its width and non-emptiness are enforced by
-- the database and not only by the request validator. Widen from `text` to
-- `varchar(64)` (a no-op for existing rows) and refuse a blank name — an account
-- whose identifier is the empty string can be created but never signed into.
ALTER TABLE users ALTER COLUMN username TYPE varchar(64);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_username_shape;
ALTER TABLE users ADD CONSTRAINT users_username_shape
    CHECK (username = btrim(username) AND length(username) BETWEEN 1 AND 64);

-- A previous revision added an `email` column here. Removed on purpose: the product
-- signs people in with a self-chosen account name, and carrying a second, half-used
-- identity column invites code to start depending on it. Dropped unconditionally —
-- it is only ever added by that one revision, and no code has ever written to it.
ALTER TABLE users DROP COLUMN IF EXISTS email;
DROP INDEX IF EXISTS idx_users_email_unique;
-- The pre-encryption column, if it exists, is left in place but unused: dropping
-- a column that might hold the only copy of someone's 2FA secret is not a
-- migration this file should perform unattended.

-- A versioned home for the account's key wrappers.
--
-- `encryption_metadata` is versioned jsonb so a future wrapper (a new KDF, a new
-- algorithm) is a data change rather than a table change. Its shape:
--   { version, dek: {alg, createdAt},
--     wrappers: { password?, server? } }
-- Every wrapper is the same {cloud:1,iv,data} AES-GCM envelope as a cloud backup, so
-- the browser and the server agree on the format by construction. `version` is
-- explicit because the format of this document must never be guessed from which
-- fields are present.
--
-- There is one arrangement now. There used to be a `privacy_mode` column choosing
-- between a `standard` account (wrappers.password + wrappers.server — the server can
-- self-unlock) and an `advanced` one (wrappers.password only — it cannot). That
-- choice was a leftover of the zero-knowledge design this service abandoned, and it
-- is gone: every account carries the server wrapper, so the server can always open
-- the records it stores. The honest bound is the one `payloadCrypto.ts` states —
-- a stolen database dump is unreadable without the deployment's key material.
--
-- `wrapped_dek` is kept in step with `wrappers.password`: it is what existing rows
-- hold and what the previous release reads, so this file neither drops it nor
-- rewrites rows that already carry a metadata document.
ALTER TABLE users ADD COLUMN IF NOT EXISTS encryption_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
-- The column and its check go unconditionally. Nothing reads or writes either any
-- more, so leaving them would only preserve a second, contradictory statement of how
-- an account's key is protected — which is exactly the residue a later change reads
-- again by mistake. `DROP COLUMN IF EXISTS` keeps this file re-runnable.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_privacy_mode_check;
ALTER TABLE users DROP COLUMN IF EXISTS privacy_mode;
-- Backfill: lift the existing password wrapper into the new document, exactly once
-- per row. Rows that already have a document (written by this release) are left
-- alone, so re-running the file changes nothing.
UPDATE users
   SET encryption_metadata = jsonb_build_object(
         'version', 2,
         'wrappers', jsonb_build_object('password', wrapped_dek)
       )
 WHERE wrapped_dek IS NOT NULL
   AND (encryption_metadata IS NULL OR encryption_metadata = '{}'::jsonb);

-- Tokens MCP clients and the web app present. Separate from the password so a
-- leaked agent token can be revoked without a password change.
CREATE TABLE IF NOT EXISTS api_tokens (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name            text NOT NULL,
    token_hash      text NOT NULL UNIQUE,
    last_used_at    timestamptz,
    expires_at      timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

-- Browser logins. Durable on purpose: the product promise is that the server does not
-- sign anyone out, and a session held only in process memory dropped every user on
-- every restart — a logout nobody chose. The row holds **no key**: a record is opened
-- from the account's own server wrapper when a request needs it, so this table answers
-- "which browser is this" and can be ended one row at a time from the device list.
--
--   `token_hash` is SHA-256 of the bearer token, the same treatment `api_tokens` gets,
--   so a dump of this table is not a set of usable logins.
--
--   `persistent` is the reader's "keep me signed in". Those rows have
--   `expires_at IS NULL` forever; every other row keeps the deployment's sliding idle
--   window and is signed out by it.
CREATE TABLE IF NOT EXISTS sessions (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash    text NOT NULL UNIQUE,
    persistent    boolean NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_seen_at  timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz,
    user_agent     text,
    ip             text,
    client_type    text,
    client_version text,
    device_os      text,
    device_form    text,
    device_model   text
);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS client_type    text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS client_version text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_os      text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_form    text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_model   text;
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions(last_seen_at DESC);

-- Operator broadcast announcements (targeted by version, platform, or language;
-- e.g. privacy policy update notices, maintenance banners, or release notes).
-- Publicly readable via GET /announcements; managed via `node dist/index.cjs announce`.
CREATE TABLE IF NOT EXISTS announcements (
    id            text PRIMARY KEY,
    kind          text NOT NULL DEFAULT 'general',
    title         text NOT NULL,
    body          text NOT NULL,
    action_label  text,
    action_url    text,
    min_version   text,
    max_version   text,
    platforms     text[],
    langs         text[],
    dismissible   boolean NOT NULL DEFAULT true,
    priority      integer NOT NULL DEFAULT 0,
    starts_at     timestamptz,
    expires_at    timestamptz,
    active        boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_announcements_active ON announcements(active, priority DESC, created_at DESC);

-- Passkeys used to live here: `webauthn_credentials` (one row per registered
-- credential, with its COSE public key and sign counter) and `webauthn_challenges`
-- (single-use ceremony nonces). Both are gone with the feature.
--
-- The feature was not merely unused. A passkey here was built to protect the data key
-- — `users.encryption_metadata` carried a `wrappers.passkeys[credential_id]` entry,
-- and the KEK came from the authenticator's WebAuthn PRF output. That is the
-- zero-knowledge design this service abandoned when it moved to a hosted model where
-- the server holds the account key material, and a passkey that no longer guards the
-- key would be a button claiming to do something it does not. Dropped rather than inert.
DROP TABLE IF EXISTS webauthn_credentials;
DROP TABLE IF EXISTS webauthn_challenges;

-- Recovery codes for the second factor. Hashed with scrypt, not stored
-- reversibly: each code bypasses 2FA, so the set is equivalent to ten spare
-- passwords and deserves the same treatment. `used_at` enforces single use.
-- A linked external identity. One row per (provider, external account), so the same
-- X or Google account cannot be attached to two users, and one user can rebind to a
-- different external account only after unlinking the old one.
--
-- ── Why this table is the anti-ban insurance ──────────────────────────────────
-- Identity and credentials are deliberately decoupled: `users` holds the account and
-- its optional password, this table holds *how else* you can get in. So a social
-- account being banned, deleted, or having its API credentials revoked costs the user
-- one button on the sign-in screen — never their medication history. They fall back to
-- the account name and password they set while the social login still worked.
--
-- `provider_user_id` is the provider's immutable id, never the @handle: handles are
-- changeable and can be released and re-registered by someone else, so keying a login
-- on one would let a handle change transfer access.
-- ── Create-or-rename, never both ──────────────────────────────────────────────
--
-- This has to be one conditional block rather than a `CREATE TABLE IF NOT EXISTS`
-- followed by a rename. Written the obvious way, a database that still has
-- `oauth_links` gets a *new empty* `oauth_accounts` from the CREATE, which then makes
-- the rename's "target does not exist" guard false — so the real rows stay behind in
-- the old table and every existing social login is silently orphaned. Found by running
-- this file against a restored copy of production; the naive version did exactly that.
DO $$
BEGIN
  IF to_regclass('public.oauth_accounts') IS NULL
     AND to_regclass('public.oauth_links') IS NOT NULL THEN
    -- Older database: take the table, and its contents, over to the current name.
    ALTER TABLE oauth_links RENAME TO oauth_accounts;
    ALTER INDEX IF EXISTS idx_oauth_links_user RENAME TO idx_oauth_accounts_user;
  ELSIF to_regclass('public.oauth_accounts') IS NULL THEN
    -- Fresh database: create it in the current shape.
    CREATE TABLE oauth_accounts (
      id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider          varchar(32) NOT NULL,
      provider_user_id  varchar(255) NOT NULL,
      handle            text,
      avatar_url        text,
      linked_at         timestamptz NOT NULL DEFAULT now(),
      last_login_at     timestamptz,
      UNIQUE (provider, provider_user_id)
    );
    CREATE INDEX idx_oauth_accounts_user ON oauth_accounts(user_id);
  END IF;

  -- Only present on tables that predate the column.
  IF to_regclass('public.oauth_accounts') IS NOT NULL THEN
    ALTER TABLE oauth_accounts ADD COLUMN IF NOT EXISTS avatar_url text;
  END IF;
END $$;

-- --- The avatar, copied onto our own origin ---------------------------------
--
-- `avatar_url` above is the *provider's* URL, and it is deliberately still kept: it is
-- the record of where the copy below came from, and nothing renders it. The browser is
-- not allowed to load it — the app is served with `img-src 'self' data: blob:` — and
-- hotlinking it would also tell X or Google each time the account page was opened.
--
-- So the bytes are stored here, once, at link/sign-in time, and re-served from
-- `PUBLIC_ORIGIN` by `GET /auth/avatar/:userId`. Not on disk in the web root, because
-- that root is deployed with `rsync -a --delete` and a fetched file would not survive the
-- next deploy; and not a bytea table of its own, because a picture belongs to exactly one
-- OAuth link and a second table would need its own cascade and its own cleanup.
--
-- `avatar_fetched_at` is the freshness stamp: it is what the avatar's ETag is built
-- from, so a new picture must write it in the same statement as the new bytes.
--
-- These are `ADD COLUMN`, so the migration is an owned-by-`hrt` `ALTER TABLE` on an
-- existing table and needs no `OWNER TO` repair — the rule in `DEPLOY.md` §6 applies to
-- changes that create or replace a table, not to this.
ALTER TABLE oauth_accounts ADD COLUMN IF NOT EXISTS avatar_image bytea;
ALTER TABLE oauth_accounts ADD COLUMN IF NOT EXISTS avatar_content_type text;
ALTER TABLE oauth_accounts ADD COLUMN IF NOT EXISTS avatar_fetched_at timestamptz;

-- Widen the provider allowlist. The original constraint admitted only 'x', which would
-- make a Google link fail at insert time with a constraint error rather than a clear
-- "unsupported provider" — the app-level check gives the better message, but the
-- database should not be the thing that decides which providers exist.
ALTER TABLE oauth_accounts DROP CONSTRAINT IF EXISTS oauth_links_provider_check;
ALTER TABLE oauth_accounts DROP CONSTRAINT IF EXISTS oauth_accounts_provider_check;
ALTER TABLE oauth_accounts ADD CONSTRAINT oauth_accounts_provider_check
    CHECK (provider IN ('x', 'google'));
-- In-flight OAuth authorizations, keyed by the `state` value.
--
-- Server-side rather than a signed cookie because the PKCE `code_verifier` must
-- be stored somewhere and must not reach the browser: the verifier is what stops
-- an intercepted authorization code from being redeemed by whoever intercepted
-- it. Single-use, short-lived, and consumed on the callback.
CREATE TABLE IF NOT EXISTS oauth_states (
    state           text PRIMARY KEY,
    code_verifier   text,
    purpose         text NOT NULL CHECK (purpose IN ('login','link')),
    -- Which provider this authorization belongs to. The callback needs it: the state is
    -- the only thing the provider echoes back, so without this column a state minted for
    -- Google would be redeemed against X's token endpoint.
    provider        varchar(32) NOT NULL DEFAULT 'x',
    -- Set for 'link': the account this authorization will be attached to.
    user_id         uuid REFERENCES users(id) ON DELETE CASCADE,
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    consumed_at     timestamptz
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);
-- Bring a database created by an earlier revision up to the shape above.
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS provider varchar(32) NOT NULL DEFAULT 'x';
-- Google has no PKCE, so its rows carry no verifier. X's path still sets one.
ALTER TABLE oauth_states ALTER COLUMN code_verifier DROP NOT NULL;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS return_uri text;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS link_session_hash text;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS allow_register boolean NOT NULL DEFAULT false;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS client_challenge text;

-- ---------------------------------------------------------------------------
-- Health records — encrypted at rest
-- ---------------------------------------------------------------------------
-- Two tables used to live here: `medication_events` and `lab_results`, each a
-- per-event row with its own AES-GCM envelope in a `jsonb` column, a `version` for
-- optimistic locking and a `deleted_at` for soft deletion. They were replaced by the
-- single `records` table further down, which stores one sealed payload per record and
-- is what the app, the export and MCP all read and write now.
--
-- They are dropped rather than left in place. Nothing has written to them since the
-- store moved, so leaving them would only preserve a second, contradictory description
-- of where a dose lives — which is the sort of thing a later change starts reading
-- again by mistake. `DROP TABLE IF EXISTS` keeps this file re-runnable, and the
-- `CASCADE` is not needed: their only foreign key was to `users`, which still exists.
DROP TABLE IF EXISTS medication_events;
DROP TABLE IF EXISTS lab_results;

-- Per-user model settings: body weight, active HRT mode, PK parameter overrides,
-- calibration method. One row per user — the settings a simulation cannot run
-- without, which is why they are not folded into the event stream.
CREATE TABLE IF NOT EXISTS user_settings (
    user_id             uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    body_weight_kg      numeric(6,2),
    -- When body_weight_kg was last written, by whichever side wrote it. The app's
    -- payload carries its own weightUpdatedAt, and sync resolves the two by stamp
    -- (see settings.ts, absorbWeight): a weight typed into the settings screen must
    -- not be undone by an export taken before it. Deliberately not the row's
    -- updated_at, which every other setting bumps - that would let an unrelated
    -- change block a legitimately newer weight from syncing.
    body_weight_updated_at timestamptz,
    hrt_mode            text NOT NULL DEFAULT 'transfem'
                        CHECK (hrt_mode IN ('transfem','transmasc')),
    calibration_method  text NOT NULL DEFAULT 'mipd'
                        CHECK (calibration_method IN ('off','ekf','ou_kalman','mipd')),
    calibration_history text NOT NULL DEFAULT 'retrospective'
                        CHECK (calibration_history IN ('forward','retrospective')),
    pk_params           jsonb,
    -- When pk_params was last written, by whichever side wrote it. The weight
    -- column above carries its own stamp for the same reason and with the same
    -- rule (see settings.ts, absorbPKParams): the row's updated_at is bumped by
    -- every unrelated settings write, so it cannot decide whether one override
    -- is newer than another.
    pk_params_updated_at timestamptz,
    timezone            text,
    -- App-only collections that are not clinical records and that no agent has a
    -- use for: dose templates and quick-dose buttons the web UI remembers. They
    -- still have to survive a sync, or switching devices loses them, but giving
    -- each its own table would put UI conveniences in the domain schema. One opaque
    -- blob keeps them syncable without pretending they are records.
    app_state           jsonb,
    updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Bring a database created by an earlier revision up to the shape above.
-- CREATE TABLE IF NOT EXISTS cannot add a column to an existing table, so the
-- stamp that sync resolves weight by needs this migration. A no-op when present.
ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS body_weight_updated_at timestamptz;
-- The same migration for the PK override stamp: a row created before pk_params
-- travelled the record path has no place to record when the override landed, and
-- without it an older device could undo a newer one. A no-op when present.
ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS pk_params_updated_at timestamptz;

-- ---------------------------------------------------------------------------
-- Audit
-- ---------------------------------------------------------------------------

-- A record that an account was deleted, deliberately carrying no identifier.
--
-- Deleting an account cascades away every row that names it, which is what makes the
-- deletion promise in the Privacy Policy true. But an operator still needs to be able
-- to answer basic questions: are accounts being deleted in bulk (abuse, or a bug),
-- and how long do people stay. Those are answerable from counts and timestamps alone.
--
-- `user_created_at` is the one field that is arguably identifying, and it is kept
-- because "how long after signing up do people leave" is the useful signal. It is a
-- timestamp at minute granularity with no account attached — write it rounded if you
-- want to be stricter. There is no username, no id, and no IP, so the row cannot be
-- tied back to a person or joined to anything.
CREATE TABLE IF NOT EXISTS deletion_log (
    id               bigserial PRIMARY KEY,
    reason           text NOT NULL,
    -- Who asked for the deletion. `reason` is the free text a caller may state
    -- ("no longer needed"); this is the actor, and it is the column the public
    -- self/admin counts read. The two were conflated until the status page's
    -- self-deletion tile was found to read `reason = 'self'`, which nothing wrote —
    -- so the tile showed zero however many accounts were deleted. Every row today is
    -- a self-deletion, because the account-deletion route is the only writer, which
    -- is why the default backfills them all correctly.
    actor            text NOT NULL DEFAULT 'self',
    user_created_at  timestamptz,
    deleted_at       timestamptz NOT NULL DEFAULT now()
);
-- Existing deployments: add the column and let the default backfill their rows, which
-- are all self-deletions for the same reason as above.
ALTER TABLE deletion_log ADD COLUMN IF NOT EXISTS actor text NOT NULL DEFAULT 'self';
CREATE INDEX IF NOT EXISTS idx_deletion_log_deleted_at ON deletion_log(deleted_at);
CREATE INDEX IF NOT EXISTS idx_deletion_log_reason ON deletion_log(reason);
CREATE INDEX IF NOT EXISTS idx_deletion_log_actor ON deletion_log(actor);
-- Records that an unlock happened, not what was read. Deliberately no record
-- contents, since the server cannot read them anyway.
--
-- These rows are removed when an account is deleted, rather than kept with a nulled
-- `user_id`. They carry an IP address, which is personal data, and the whole point of
-- deletion is that nothing linkable survives. The aggregate fact of the deletion is
-- preserved in `deletion_log` without identifiers.
CREATE TABLE IF NOT EXISTS auth_events (
    id          bigserial PRIMARY KEY,
    user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
    kind        text NOT NULL,
    ip          inet,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_events_user_time ON auth_events(user_id, created_at DESC);

-- Read-only share links. The whole point of the feature is to show a dosage history to
-- someone who has no account, so the design decisions that matter are about what the
-- row does *not* contain.
--
-- `token_hash`, not the token: the link is the credential, and a database dump should
-- not hand over working links. It is a hash rather than an encrypted value because the
-- server never needs to show the link again — the user keeps the URL.
--
-- `snapshot` holds only what the sharer chose to publish: the dose events and the
-- modelled curve. No lab results, no weight, no profile. That is enforced where the
-- snapshot is built and by a test on this table's shape, because a column that could
-- hold a lab value is a column that eventually will.
--
-- `password_hash` is scrypt, the same treatment as a login password, since a share
-- password guards health data in exactly the same way.
--
-- `expires_at` is NOT NULL: a link that never dies is a disclosure waiting to happen,
-- and the UI always sets a window. Expiry is checked on read rather than by a sweeper,
-- so a lapsed link is refused even if no cleanup has run.
CREATE TABLE IF NOT EXISTS shares (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash       text NOT NULL UNIQUE,
    password_hash    text,
    live             boolean NOT NULL DEFAULT false,
    snapshot         jsonb NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    expires_at       timestamptz NOT NULL,
    failed_attempts  integer NOT NULL DEFAULT 0,
    locked_until     timestamptz
);
CREATE INDEX IF NOT EXISTS idx_shares_user ON shares(user_id);
-- Per-share password guessing backoff. Defends against distributed/rotating IP
-- attacks by enforcing lockouts at the individual share level.
ALTER TABLE shares ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE shares ADD COLUMN IF NOT EXISTS locked_until timestamptz;
-- Expiry is per-row and short, so the token hash is the only lookup that needs help.
-- The unique constraint above already serves it.

-- ---------------------------------------------------------------------------
-- Records — the encrypted business payload
-- ---------------------------------------------------------------------------
--
-- One row per dose / lab result / note. What the server may look at is deliberate
-- and small: *who*, *when*, and a coarse *category*, which is what pagination and
-- retention need. Everything a person typed — medication name, dose, lab values,
-- free-text notes — is JSON, sealed as one AES-256-GCM blob in `payload_encrypted`.
--
-- Per-field encryption was rejected on purpose: it would leak the shape of every
-- record (which fields exist, how many of each) while buying nothing, because the
-- same process holds the key either way. One blob per record leaks nothing but size.
--
-- Each blob is sealed under its own account's DEK, so one leaked account key opens one
-- history. This is encryption at rest, NOT end-to-end: the server decrypts on read,
-- because it is the API that answers, and every DEK is also wrapped under
-- `SERVER_DEK_KEY`. The honest claim is "a stolen database dump is useless without an
-- account's data key", and that is all this table is designed to deliver.
--
--   `taken_at` is plaintext because the timeline is ordered and paged by it. It is a
--   real privacy cost — the server learns when someone doses — and it is the price of
--   not pulling the entire history to the client to sort it there.
--
--   `payload_encrypted` is TEXT holding "v2:iv:tag:ciphertext", sealed under the
--   account's DEK. The `v2:` tag is required on read: a value with no tag is the old
--   deployment-wide shape, which `openPayload` refuses rather than guessing at. See
--   src/payloadCrypto.ts. TEXT rather than bytea so the column is readable in a psql
--   session during an incident, at a 33% storage cost.
CREATE TABLE IF NOT EXISTS records (
    -- TEXT, not uuid: the id is minted by the client, and the client's ids are
    -- human-readable and structured (`dose:transfem:<id>`), which is what makes a
    -- retried write idempotent and a record traceable back to what it holds. A uuid
    -- column would reject every one of them at insert time.
    --
    -- The key is `(user_id, id)`, NOT `id` alone. Most of the client's ids carry a
    -- uuid and so are already unique, but the scalars do not: `scalar:weight`,
    -- `scalar:pkParams` and `scalar:appSettings` are fixed names, one per account.
    -- A key on `id` alone let the *first* account to sync claim them globally, and
    -- every account after it got `id_unavailable` on those records — which the app
    -- reads as a failed sync, so it retried forever and never reached a clean state.
    -- That is the 2026-09-22 "同步失败" report: the second user on the deployment
    -- could not sync at all, and the first showed no symptom at all.
    id                 text NOT NULL,
    user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    taken_at           timestamptz NOT NULL,
    category           varchar(32) NOT NULL DEFAULT 'dose',
    payload_encrypted  text NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, id)
);

-- The timeline query: one user's records, newest first, paged. Descending to match
-- the read, so the index serves the order with no sort step.
CREATE INDEX IF NOT EXISTS idx_records_user_taken_at
    ON records(user_id, taken_at DESC);

-- Category filtering (the lab list vs the dose list) alongside the same ordering.
CREATE INDEX IF NOT EXISTS idx_records_user_category_taken_at
    ON records(user_id, category, taken_at DESC);

-- A previous revision carried a separate `client_id` for idempotent pushes. The id is
-- chosen by the client, so it already is that identity; keeping both meant a re-sync
-- hit the primary key while the client-id constraint pointed somewhere else, and every
-- second sync failed.
DROP INDEX IF EXISTS idx_records_user_client_id;
ALTER TABLE records DROP COLUMN IF EXISTS client_id;

-- Change cursor for incremental sync.
--
-- `users.sync_version` is bumped once per write request, and every row that request
-- touches is stamped with that value. A client that remembers the version it last saw
-- can then ask for "rows newer than N" instead of reading the whole history on every
-- poll. Rows that predate this column stay at 0, so a client with no cursor — and every
-- existing install on upgrade — falls back to the full read.
--
-- The index is (user_id, sync_version, id) rather than (user_id, sync_version) alone
-- because a page boundary must land *inside* a group of rows sharing one version: the
-- same same-instant tie that `taken_at` paging needed `id` for.
ALTER TABLE users ADD COLUMN IF NOT EXISTS sync_version bigint NOT NULL DEFAULT 0;
-- Restore epochs default to zero for existing clients until a restore protocol is enabled.
ALTER TABLE users ADD COLUMN IF NOT EXISTS restore_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE records ADD COLUMN IF NOT EXISTS sync_version bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_records_user_sync_version
    ON records(user_id, sync_version, id);

-- `records.id` was `uuid` in the revision that introduced the table. The client's ids
-- are structured strings (`dose:transfem:<id>`), so every write failed with "invalid
-- input syntax for type uuid" until this widens the column. Existing values were uuids,
-- which are valid text, so the cast is lossless.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'records'
       AND column_name = 'id' AND data_type = 'uuid'
  ) THEN
    ALTER TABLE records ALTER COLUMN id TYPE text USING id::text;
    ALTER TABLE records ALTER COLUMN id DROP DEFAULT;
  END IF;
END $$;

-- Move the primary key from `id` to `(user_id, id)`.
--
-- The scalars are named the same on every account (`scalar:weight` and friends), so a
-- key on `id` alone made the first account to sync their permanent owner and refused
-- every other account with `id_unavailable` — surfacing in the app as a sync that
-- failed and retried forever. Widening the key is the fix; the rows themselves were
-- always correct, only the constraint was wrong.
--
-- Guarded on the current key's shape so this is a no-op after the first run and safe on
-- a fresh database, where CREATE TABLE above already made the composite key.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'records'::regclass
       AND contype = 'p'
       AND conname = 'records_pkey'
       AND array_length(conkey, 1) = 1
  ) THEN
    ALTER TABLE records DROP CONSTRAINT records_pkey;
    ALTER TABLE records ADD PRIMARY KEY (user_id, id);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Push (FCM)
-- ---------------------------------------------------------------------------
-- A device's FCM registration token, one row per device. The token is the address
-- FCM delivers to. It is scoped to the account and removed on sign-out.
--
-- PRIMARY KEY (user_id, token): a device that re-registers the same token is a
-- no-op. Scoping the key by user_id keeps a re-assignment safe.
CREATE TABLE IF NOT EXISTS device_tokens (
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token       text NOT NULL,
    platform    text NOT NULL DEFAULT 'android',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, token)
);
-- Expire ambiguous registrations; a device re-registers under its current account.
DO $$
BEGIN
  IF to_regclass('idx_device_tokens_token') IS NULL THEN
    LOCK TABLE device_tokens IN SHARE ROW EXCLUSIVE MODE;
    DELETE FROM device_tokens WHERE token IN (
      SELECT token FROM device_tokens GROUP BY token HAVING count(*) > 1
    );
    CREATE UNIQUE INDEX idx_device_tokens_token ON device_tokens (token);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens(user_id);

-- One row per dose instance the server has ALREADY pushed a supplementary reminder
-- for. Its whole purpose is dedup: the scanner runs on an interval and must not
-- re-push an instance it already nudged. A dose instance is (user, plan, due time).
CREATE TABLE IF NOT EXISTS push_log (
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_id     text NOT NULL,
    due_at      bigint NOT NULL,
    sent_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, plan_id, due_at)
);
CREATE INDEX IF NOT EXISTS idx_push_log_sent ON push_log(sent_at);

-- The public thank-you list.
--
-- Two sources with different trust levels. A BMC row is written only by a webhook
-- whose HMAC has been checked, so it is approved on arrival. A crypto row is a
-- claim — a transaction hash and a nickname — and stays `pending` until the
-- maintainer has looked the hash up on an explorer and approved it. Only
-- `approved` rows are ever served publicly.
--
-- `bmc_payment_id` is the provider's payment id, not the event id: webhook retries
-- carry a new event id but the same payment, so the payment is what makes the
-- insert idempotent. `tx_hash` is unique for the same reason — one transaction
-- cannot buy two places on the list.
CREATE TABLE IF NOT EXISTS supporters (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    display_name   text NOT NULL,
    source         text NOT NULL CHECK (source IN ('kofi', 'bmc', 'crypto', 'afdian')),
    status         text NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved')),
    tx_hash        text,
    bmc_payment_id text,
    afdian_order_no text,
    created_at     timestamptz NOT NULL DEFAULT now(),
    approved_at    timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_supporters_tx ON supporters (tx_hash);
-- Preserve the earliest accepted claim when old hexadecimal spellings collide.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'supporters'::regclass
                 AND conname = 'supporters_tx_hex_canonical') THEN
    LOCK TABLE supporters IN SHARE ROW EXCLUSIVE MODE;
    DELETE FROM supporters WHERE id IN (
      SELECT id FROM (
        SELECT id, row_number() OVER (PARTITION BY lower(tx_hash) ORDER BY created_at, id) AS ordinal
        FROM supporters WHERE tx_hash ~ '^(0x)?[0-9A-Fa-f]{64}$'
      ) claims WHERE ordinal > 1
    );
    UPDATE supporters SET tx_hash = lower(tx_hash)
     WHERE tx_hash ~ '^(0x)?[0-9A-Fa-f]{64}$' AND tx_hash <> lower(tx_hash);
    ALTER TABLE supporters ADD CONSTRAINT supporters_tx_hex_canonical CHECK
      (tx_hash !~ '^(0x)?[0-9A-Fa-f]{64}$' OR tx_hash = lower(tx_hash));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'supporters'::regclass
                 AND conname = 'supporters_status_v2') THEN
    ALTER TABLE supporters DROP CONSTRAINT IF EXISTS supporters_status_check;
    ALTER TABLE supporters ADD CONSTRAINT supporters_status_v2 CHECK
      (status IN ('pending','approved') OR (source = 'bmc' AND status = 'revoked'));
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS idx_supporters_bmc ON supporters (bmc_payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_supporters_afdian ON supporters (afdian_order_no);

-- Added after the table's first release. The API poll identifies a sponsor by the
-- Afdian user id (the sponsor list has no order number), and one sponsor must map to
-- one row no matter how many times the poll sees them.
ALTER TABLE supporters ADD COLUMN IF NOT EXISTS afdian_user_id text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_supporters_afdian_user ON supporters (afdian_user_id);

-- Ko-fi webhook support (migrated from Buy Me a Coffee).
ALTER TABLE supporters ADD COLUMN IF NOT EXISTS kofi_transaction_id text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_supporters_kofi ON supporters (kofi_transaction_id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'supporters'::regclass
                 AND conname = 'supporters_source_v2') THEN
    ALTER TABLE supporters DROP CONSTRAINT IF EXISTS supporters_source_check;
    ALTER TABLE supporters ADD CONSTRAINT supporters_source_v2 CHECK
      (source IN ('kofi', 'bmc', 'crypto', 'afdian'));
  END IF;
END $$;

-- When the Afdian API poll first ran. The first pass records "now" and imports
-- nothing, so supporters from before this feature existed are never retroactively
-- published. A later payment updates last_pay_time and does get imported.
CREATE TABLE IF NOT EXISTS supporter_sync_state (
    source     text PRIMARY KEY,
    since      timestamptz NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_supporters_public
    ON supporters (status, approved_at DESC NULLS LAST, created_at DESC);

-- Binds a self-hosted database to its original master key; contains no plaintext key.
CREATE TABLE IF NOT EXISTS deployment_key_guard (
  id integer PRIMARY KEY CHECK (id = 1),
  envelope jsonb NOT NULL
);

-- Random anonymous UUID for a self-hosted instance's opt-out heartbeat (no PII).
CREATE TABLE IF NOT EXISTS self_host_identity (
  id integer PRIMARY KEY CHECK (id = 1),
  instance_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Anonymous self-hosted instance heartbeats (official server). Stores no IP, domain, or user data.
CREATE TABLE IF NOT EXISTS self_host_instances (
  instance_id uuid PRIMARY KEY,
  version text NOT NULL,
  arch text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_self_host_instances_last_seen
  ON self_host_instances (last_seen_at DESC);

RESET statement_timeout;
RESET lock_timeout;


-- Reject encrypted writes prepared before a key rotation.
ALTER TABLE users ADD COLUMN IF NOT EXISTS key_generation bigint NOT NULL DEFAULT 0;
