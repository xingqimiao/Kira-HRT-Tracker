# Deployment

> **Want to run your own instance? Choose [public server](../deploy/self-host/SERVER.en.md) or [LAN / NAS](../deploy/self-host/LAN.en.md); 中文：[公网服务器](../deploy/self-host/SERVER.md) / [局域网与 NAS](../deploy/self-host/LAN.md).** [Maintenance](../deploy/self-host/MAINTENANCE.en.md) covers backups, upgrades and recovery. These guides use Docker and a local key; no Oracle, OAuth or Firebase account is required. The two GHCR packages are pulled automatically. This document describes the official service's custom OCI/systemd deployment and Android releases; its domain, `/hrt` prefix and developer-portal setup are not prerequisites for self-hosting.

Target: the web app at `hrt.kiramyao.com`, this service on `api.kiramyao.com`
**under the `/hrt` prefix**, alongside an existing comment service that owns
`/comments/*` on the same API host.

The host shares one origin, so every service gets a prefix. That is not a
preference — without it, both services would want `/auth/x/callback`, and a
collision between two OAuth callbacks does not fail loudly. It silently redeems one
app's authorization codes against the other app's state table.

```
https://api.kiramyao.com
├── /comments/*      ← the existing comment service (health, api, auth/x, admin)
└── /hrt/*           ← this service
    ├── /hrt/health
    ├── /hrt/stats            ← public aggregate counts, no identifiers
    ├── /hrt/auth/register, /hrt/auth/login, /hrt/auth/logout
    ├── /hrt/auth/x/*, /hrt/auth/google/*, /hrt/auth/credentials/bind
    ├── /hrt/auth/sessions, /hrt/auth/account, /hrt/auth/account/delete
    ├── /hrt/api/settings, /hrt/api/records, /hrt/api/tokens
    └── /hrt/mcp
```

Note the shape: `/<service>/auth/...` and `/<service>/api/...`, with no bare
`/healthz`. That mirrors the comment service's own layout, so the two read the same
way. `/hrt/stats` is deliberately outside `/api/`: it takes no token and belongs
with `/health` as a public read.

---

## 1. Values for the X developer portal

Register at <https://developer.x.com>. Three fields are required before a client id
and secret are issued, and all three must be filled even though only the first is
used by the login flow.

| Portal field | Value |
|---|---|
| **Callback URI / Redirect URL** (required) | `https://api.kiramyao.com/hrt/auth/x/callback` |
| **Website URL** (required) | `https://hrt.kiramyao.com` |
| **Organization name** | your real name or org — shown on the consent screen |
| **Organization URL** | `https://kiramyao.com` |
| **Terms of Service** | leave empty (see below) |
| **Privacy Policy** | `https://kiramyao.com/privacy` |

The callback **must** match `X_REDIRECT_URI` byte for byte, prefix included.

**Leave Terms of Service empty.** It is optional: X only requires the Terms and
Privacy Policy URLs when the app requests users' email addresses, and this app has
`requestEmailAddress: false`. The field is in the portal, but filling it is not a
condition of the app working.

This project used to publish one at `/terms`. It was removed: it duplicated the app's
own disclaimer, and the parts that were not duplication — governing law, jurisdiction,
liability cap — were guesses about an operator that does not exist as an entity. The
medical disclaimer belongs where the reader is about to act on an estimate, which is
the in-app `DisclaimerModal` and the line under a shared chart
(`src/i18n/share.ts`), both already present.

The Privacy Policy lives at `https://kiramyao.com/privacy` — the wider KiraMyao Equal
policy, whose §26 covers Kira HRT Tracker. The app subdomain used to serve its own copy at
`hrt.kiramyao.com/privacy`, added for Google's brand verification because the policy
must be "hosted within the same domain as your application's home page"; that page and
its `public/privacy/` source have been **removed on purpose**. The same-domain
condition is therefore no longer met, so a future verification attempt can fail on it —
that is a known, accepted trade, not a regression. Google also requires the home page to
describe the app and link to the policy, which is why `index.html` carries real content
inside `#root` (`index.tsx` clears it before the first render), and that link now points
at the absolute policy URL.

Account deletion is implemented, so its deletion promise can be made honestly.

### Serving anything static on this host (the lesson the Terms page left behind)

There is no Terms page any more, but the trap it was built to avoid still applies to
any future static document under `hrt.kiramyao.com` (a licence page, an imprint, a
notice): **URL checkers do not execute JavaScript**, so an SPA route returns an empty
application shell that reads as a broken link.

Three things are needed, and all are in place:

1. The document must be a **real file** copied to the web root at build time, not a
   route — anything in `public/` is, e.g. `public/x/index.html -> dist/x/index.html
   -> https://hrt.kiramyao.com/x`.
2. Caddy must reach a directory's `index.html`. It uses
   `try_files {path} {path}/index.html /index.html`; the middle term is the one that
   matters. Without it `/x` falls through to the SPA shell while `/x/index.html` works,
   which passes a manual check and fails an automated one — exactly the bug `/terms`
   had before it was fixed, and it was live for a while because a person sees a
   working page (the shell loads the app).
3. Every reference inside the page must be **root-absolute** (`/about/about.js`,
   `/brand/…`, `/about/en/`), never relative. That middle term serves `/x` *as*
   `/x/index.html` while the browser keeps `/x` as the base URL, so `src="about.js"`
   asks for `/about.js`. This is what `/about` looked like on 2026-10-25: the full
   34 KB document arrived, but both scripts and all eight screenshots 404'd and the
   language button pointed at `/en/`; `/about/` was unaffected. `scripts/check-web-bundle.mjs`
   now fails the build on a relative `src`/`href` in any served page.

Verify with JavaScript **disabled**, which is the only way to see what a checker sees:

```bash
curl -s https://hrt.kiramyao.com/<path> | wc -c        # a shell is ~2 KB, real content is much more
```

### Attribution is a requirement, not a courtesy

The upstream project's README asks that a public deployment **visibly link back to the
algorithm repository** and respect its licence terms. This is wired in three places:

| Where | What |
|---|---|
| App → Settings → About | a row titled "Algorithm & model credits", describing the source and linking to the repo |
| `THIRD-PARTY-LICENSES.md` | the model grant in full, plus each upstream copyright notice (Oyama MIT, Transmtf MIT, Featherline GPL-3.0) |
| `README.md` | the upstream project's own attribution section, untouched |

A link nobody can find does not satisfy "visibly", which is why the app row carries a
description line rather than being a bare icon.

**One thing to be aware of before deploying publicly** — see the licence note at the
end of this file. The algorithm repository does not declare a licence.

The two policy URLs must resolve. X checks them, and this app stores health data, so
a privacy policy is not paperwork here. The page needs at least:

- records are encrypted with AES-256-GCM and the key is held separately from the database,
- an X or Google account is only used to identify you, and never yields the record key,
- what is stored: dose logs, lab results, body weight.

Until a provider is configured the service runs normally on username + password,
`/hrt/health` reports `"x_login": false` / `"google_login": false`, and the sign-in
screen hides that button.

---

## 1b. The credentials you already have

`oauth2.0.txt` in the repo root holds the X client id and secret. They are now:

- **gitignored** (`.gitignore` has `oauth*.txt`, verified with `git check-ignore`), so
  `git add .` cannot commit them. This matters: an OAuth client secret in a public
  repository is a credential leak, and rotating it invalidates every stored login.
- **loaded into `server/.env`** for local development, which is itself gitignored.

Verified working end to end — the server boots with them and reports X login enabled:

```
boot    -> hrt-server: public=... x_login=on
health  -> {"ok":true,"service":"hrt","mount":"/","x_login":true}
/auth/x/start -> 200, authorize URL at https://twitter.com/i/oauth2/authorize
             client_id matches .env, scope=users.read tweet.read, PKCE=S256, secret not in the URL
```

**For production, change `X_REDIRECT_URI`** in `/srv/hrt/.env`:

```ini
X_REDIRECT_URI=https://api.kiramyao.com/hrt/auth/x/callback
```

X compares the callback byte for byte against the portal value. The local `.env` uses
`http://127.0.0.1:8788/auth/x/callback`, which X only accepts for `localhost` — and it
must be listed in the portal's Callback URI field if you want to test the flow locally.

---

## 2. Server setup

### 2.1 Layout

```
/srv/hrt/
  dist/index.cjs     # built bundle (npm run build)
  package.json
  node_modules/      # npm ci --omit=dev
  schema.sql
  .env               # chmod 600, owned by the service user
```

### 2.2 Database

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE hrt WITH LOGIN PASSWORD 'CHANGE_ME_STRONG';
CREATE DATABASE hrt OWNER hrt;
SQL
```

### 2.3 Environment

```bash
sudo install -d -o hrt -g hrt -m 750 /srv/hrt
sudo install -o hrt -g hrt -m 600 /dev/null /srv/hrt/.env
```

```ini
NODE_ENV=production

DATABASE_URL=postgres://hrt:CHANGE_ME_STRONG@127.0.0.1:5432/hrt

# The web app's origin: the only origin CORS allows, and where the OAuth callback
# sends the browser back to.
PUBLIC_ORIGIN=https://hrt.kiramyao.com

# This service's host and mount prefix. The prefix must match the reverse proxy's
# routing and the X Callback URI.
API_ORIGIN=https://api.kiramyao.com
BASE_PATH=/hrt

PORT=8788
BIND_HOST=127.0.0.1
# Only when Cloudflare is the sole ingress and overwrites this header:
TRUSTED_IP_SOURCE=cf

# Upgrade note: unset defaults to socket. Behind a proxy this groups clients in
# one rate-limit bucket. Configure the source only after securing the ingress;
# use xff when Caddy overwrites X-Forwarded-For for every request.

# "Replace the cloud" (POST /api/restore). Off unless set to 1: enabling it lets
# a client replace every record and setting in the account, which every other
# client must re-read before it can write again. Leave it off until that
# client behaviour is acceptable. With an account already restored, keeping it
# off still refuses stale writers (the generation gate is separate), so this is
# also the rollback target.
# RESTORE_ENABLED=1

# Wraps each account's data key, alongside the password wrapper. Every account carries
# that wrapper, which is what lets provider sign-in finish in one round-trip and lets a
# durable `hrt_` agent token read records with no live unlock. Required in production:
# the server refuses to boot without it. Both values are identifiers, not secrets — get
# both from the OCI console (the vault's cryptographic endpoint and the key's OCID), and
# create nothing on this box: the instance authenticates with Instance Principals and
# holds no key material.
KMS_KEY_OCID=ocid1.key.oc1.<region>..<key-ocid>
KMS_CRYPTO_ENDPOINT=https://<vault-id>-crypto.kms.<region>.oraclecloud.com

SESSION_TTL_MINUTES=10080

# Per-IP budgets. Raise if a shared NAT hits them. Defaults: 5 / 10 / 5 per minute.
# RATE_LIMIT_LOGIN=10
# RATE_LIMIT_REGISTER=5
# RATE_LIMIT_WINDOW_MS=60000

# Provider login. Omit a provider's pair to run without it; the app then reports it
# as unconfigured and hides the button. Half-configured is refused at boot.
X_CLIENT_ID=<from the portal>
X_CLIENT_SECRET=<from the portal>
X_REDIRECT_URI=https://api.kiramyao.com/hrt/auth/x/callback

GOOGLE_CLIENT_ID=<from the Google Cloud console>
GOOGLE_CLIENT_SECRET=<from the Google Cloud console>
GOOGLE_REDIRECT_URI=https://api.kiramyao.com/hrt/auth/google/callback
```

`TOTP_ENC_KEY` is gone: it sealed second-factor secrets, and there is no second
factor any more. Leaving it in `.env` is harmless — nothing reads it.

Leave `PORT` at 8788 — the comment service is on its own port, and nothing here
depends on which.

### 2.4 Migrate

```bash
sudo -u hrt env $(sudo grep -v '^#' /srv/hrt/.env | xargs) \
  node /srv/hrt/dist/index.cjs migrate
```

Idempotent, and includes `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` for columns added
after the first release, so re-running against an existing database is safe.

### 2.5 systemd

`/etc/systemd/system/hrt-server.service`:

```ini
[Unit]
Description=HRT tracker API and MCP server
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=hrt
Group=hrt
WorkingDirectory=/srv/hrt
EnvironmentFile=/srv/hrt/.env
ExecStart=/usr/bin/node /srv/hrt/dist/index.cjs http
Restart=on-failure
RestartSec=5

NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
# Left false on purpose: V8 needs writable-executable memory for JIT, and enabling
# this makes Node die at startup with an unhelpful signal.
MemoryDenyWriteExecute=false
ReadWritePaths=/srv/hrt

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now hrt-server
curl -s localhost:8788/hrt/health
```

Note the prefix even on loopback: the service expects it on every request, since
stripping happens at the router.

---

## 3. Reverse proxy

**Append** to the existing Caddyfile. The comment service's blocks are untouched.

The ordering rule that matters: the `/hrt/*` block must come before any catch-all,
and `/hrt/mcp` needs buffering off or tool calls appear to hang.

```caddyfile
# --- HRT API, mounted at /hrt on the shared API host ---------------------
# Caddy matches most-specific-first, so /hrt/* wins without disturbing /comments/*.
api.kiramyao.com {
    encode zstd gzip

    # The MCP endpoint is a streaming JSON-RPC transport. Flushing must not wait for
    # a full buffer.
    handle /hrt/mcp {
        reverse_proxy 127.0.0.1:8788 {
            flush_interval -1
            transport http {
                read_timeout 0
                write_timeout 0
            }
        }
    }

    handle /hrt/* {
        reverse_proxy 127.0.0.1:8788 {
            # Overwrite the header instead of appending to what the client sent.
            #
            # The API's per-IP buckets (login, register, account deletion, share
            # unlock, OAuth start) use TRUSTED_IP_SOURCE. Set cf only when the
            # origin accepts Cloudflare traffic exclusively. For direct Caddy
            # ingress use xff, which this line overwrites with the peer address.
            # With the default socket mode all proxied clients share one bucket.
            header_up X-Forwarded-For {remote_host}
        }
    }

    # Everything else on this host belongs to the comment service. If its block is
    # already defined for this hostname, leave it alone; this one only claims /hrt.
    log {
        # Never log bodies: they contain doses and lab values.
        output file /var/log/caddy/hrt-api.log
        format json
    }

    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        -Server
    }
}

# --- HRT web app ---------------------------------------------------------
hrt.kiramyao.com {
    encode zstd gzip
    root * /srv/hrt-web

    # Android's updater fetches this JSON from the website origin. It must be
    # served as a real file, never through the SPA fallback (which returns HTML
    # with status 200 and makes the updater silently ignore the response).
    @android_updates path /android/*
    handle @android_updates {
        header Cache-Control "no-cache, no-store, must-revalidate"
        header Access-Control-Allow-Origin "http://tauri.localhost"
        file_server
    }

    # The SPA shell belongs to a *navigation*, never to a missing asset.
    #
    # A site-level `try_files {path} /index.html` answers every unmatched path with
    # the shell, and Caddy's static handler reports that as a 200 `text/html`. For
    # `/ocr/*` that is worse than a 404: those files are cached by URL (the service
    # worker's `ocr-assets` cache in `vite.config.ts`, plus the browser's own
    # cache), so a single missing language file is stored *as* the language file and
    # served for a year. tesseract.js then initialised without Chinese, read a
    # Chinese label as noise, and reported "no usable values" on a perfectly legible
    # report — and no redeploy could clear it, because the poisoned copy is in the
    # client. A local `vite preview` cannot reproduce this, because it answers the
    # same missing path with a real 404. The engine is PP-OCRv6 now and the failure
    # mode is unchanged: a 2 KB HTML page handed to `InferenceSession.create` is
    # either an opaque protobuf error or, worse, a model that loads and reads noise.
    #
    # `file_server` alone returns 404 for anything not on disk, so the asset paths
    # are matched without the fallback. `/sw-*.js` is here for the same reason: a
    # stale service worker's script URL must 404 (which makes the browser drop the
    # registration) rather than be answered with an HTML document that cannot parse
    # as a worker, which would pin the client to the old build.
    #
    # NOTE: the live Caddyfile on the box has moved past this shape — it uses a
    # single `@static_assets path_regexp` (see the KEEP/sw cleanup note further
    # down) so that a missing asset 404s by `not file` rather than by an enumerated
    # path list. Read the live file before editing, not this snippet.
    @asset path /assets/* /ocr/* /sw-*.js
    handle @asset {
        # The worker script must not be edge-cached, or a deploy never reaches an
        # installed client: with no header Cloudflare applies its default Browser
        # Cache TTL (4h), the bytes at the worker's URL never change, and the
        # browser concludes "no new version" — the exact failure the commit-stamped
        # `sw-<sha>.js` filename exists to avoid, still live for every *old* name
        # an existing client is registered against.
        #
        # Scoped to the worker only. `assets/*` and `ocr/*` carry content hashes
        # and must stay long-lived; caching those is the point.
        #
        # The regex must cover the BARE `/sw.js` too, not only `sw-<sha>.js`.
        # `sw-[\w]+\.js` does not match `sw.js` (no hyphen), so the bare path fell
        # through to the SPA branch and went out with no Cache-Control at all —
        # found live on 2026-09-24 by curling the header per path. Use
        # `sw(-[\w]+)?\.js`.
        #
        # ALSO list `firebase-messaging-sw.js`, which the Workbox worker pulls in via
        # `importScripts` (it is a FIXED filename, not content-hashed, and NOT part of
        # the precache). It matched neither this regex nor the `@static_assets` one, so
        # it went out at Cloudflare's default 2h TTL — a change to FCM background
        # handling (e.g. the dedup set) sat at the edge and looked undeployed. Added
        # 2026-10-13; add it to BOTH the `@static_assets` regex (so it is served) and
        # this one (so `no-cache` applies).
        @worker path_regexp worker ^/(firebase-messaging-sw\.js|sw(-[\w]+)?\.js|workbox-[\w]+\.js|registerSW\.js)$
        header @worker Cache-Control "no-cache, no-store, must-revalidate"
        header @worker Pragma "no-cache"
        header @worker Expires "0"

        file_server
    }

    # Everything else is the SPA.
    handle {
        try_files {path} /index.html
        file_server
    }

    # The account avatar, proxied to the API and **rewritten onto this origin**.
    #
    # Two things are happening here and both are needed. The picture is copied from
    # Google or X once, at sign-in, into `oauth_accounts.avatar_image`, and
    # `GET /hrt/auth/avatar/<id>` on the API serves it back. But `img-src 'self'` does not
    # allow `api.kiramyao.com`, so loading it from there is blocked by the browser — which
    # is the very bug this feature exists to fix, and it would look identical to "we never
    # stored a picture".
    #
    # So the app's **own** origin proxies it, and the proxied response names this origin in
    # `Content-Location`. That header is not decoration: the API reports the absolute
    # URL in `/auth/account`, and this is what makes the browser resolve that URL
    # against `hrt.kiramyao.com`. Leave the block out and avatars disappear, with a CSP
    # error in the console and nothing in the server log.
    #
    # Two details the 2026-09-22 deployment got wrong, both worth stating because each
    # fails as "a 404 that looks like a working response":
    #
    #   1. This service is mounted at `/hrt` on 8788, so the upstream needs the prefix
    #      the app's own URL does not have. Without the `rewrite` the proxy asks the API
    #      for `/auth/avatar/<id>`, which is outside the mount and 404s.
    #   2. Caddy 2.6 has **no** `http.reverse_proxy.upstream.uri.path.file` placeholder —
    #      writing one emits it verbatim, and a literal `{…}` in `Content-Location`
    #      resolves to nothing. The value is the request's own path, captured before the
    #      rewrite adds the prefix. (`Content-Location` is not decoration: the API reports
    #      the avatar as an absolute `api.kiramyao.com` URL, and this header is what makes
    #      the browser resolve it against the app's origin, which `img-src 'self'` allows.)
    handle /auth/avatar/* {
        header Content-Location {http.request.uri.path}
        rewrite * /hrt{uri}
        reverse_proxy 127.0.0.1:8788 {
            header_up Host {upstream_hostport}
        }
    }

    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "no-referrer"
        # `connect-src` gained the app's own origin. The CSP in this header (and the
        # equivalent one on the API host) is delivered as a response header, but the
        # browser enforces it against the document's *own* origin, so every fetch the
        # bundle makes to `hrt.kiramyao.com/auth/avatar/...` had to be allowed here.
        # Nothing external was added: `img-src` stays `self`, which is the point — a
        # provider CDN in that list is what this design exists to avoid.
        #
        # `'wasm-unsafe-eval'` is the one keyword the scan feature needs and cannot work
        # without. ONNX Runtime Web compiles its WebAssembly module with
        # `WebAssembly.instantiate`, and a bare `script-src 'self'` blocks that in every
        # current browser — the scan fails with a CSP violation and nothing in the
        # server log. The keyword re-enables *only* WebAssembly compilation: unlike
        # `'unsafe-eval'` it does not allow `eval()` or `new Function()` for JavaScript,
        # and it does not widen `connect-src`, so the runtime and the models are still
        # fetched from this origin and nowhere else. Do not substitute the broader
        # keyword for it.
        #
        # Cloudflare appears twice for two reasons: Turnstile (the register form) and
        # Web Analytics, which the zone injects into proxied HTML. The analytics
        # beacon is wanted here — do not "tighten" it away without asking the owner.
        #
        # Turnstile is the one third-party origin and it needs three slots: the loader
        # script, the challenge iframe, and its own connect calls. `worker-src blob:`
        # and `media-src blob:` cover ONNX Runtime and the OCR preview respectively.
        #
        # No `'unsafe-inline'` on `script-src`: the boot script that sets the theme
        # class before first paint now lives in `/theme-init.js` (it is a classic,
        # blocking file, so it still beats the first paint). Inline `application/ld+json`
        # is not a JavaScript type and is not restricted by `script-src`.
        Content-Security-Policy "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://hrt.kiramyao.com https://api.kiramyao.com https://challenges.cloudflare.com https://cloudflareinsights.com; frame-src https://challenges.cloudflare.com; worker-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'"
        -Server
    }
}
```

**What the scan needs from the policy.** The lab-report scan runs PP-OCRv6 through ONNX
Runtime Web, which is WebAssembly, so `script-src` must carry `'wasm-unsafe-eval'` — see
the note in the block above. Nothing else changes: the runtime, both models and the
character dictionary are served from `/ocr/*` on this host, which `default-src 'self'`
already allows; they load on the main thread with a single thread, so no `worker-src` and
no COOP/COEP (`crossOriginIsolated`) headers are needed; and the ONNX Runtime WASM
binary is fetched with `fetch()`, which `connect-src 'self'` covers. The `@asset` block
above must keep matching `/ocr/*`: a model answered with the SPA shell instead of a
404 is a 200 the client would otherwise cache *as* a model.

**The avatar relies on the CSP being on this host, not on Cloudflare's default.** The
policy is live: `curl -I https://hrt.kiramyao.com/` returns the `Content-Security-Policy`
above, and every page under this host — the SPA *and* the static pages in `public/` — is
enforced against it. Do not take an older copy of this document's "documented but not
live" wording as current; that was the state on 2026-09-21, before 2.1.0 shipped the
header, and leaving the claim in place is exactly how `/about/` came to be blanked by a
policy nobody remembered was active (see the next section).

The avatar still relies on the proxy: `img-src` allows `'self'` and the API origin, not
`lh3.googleusercontent.com`, so a hotlinked picture would be blocked the moment this
header is served.

**What that means for the trade.** The plan is still to store the picture rather than
hotlink it, for the reason that survives either way: a hotlinked avatar is a request to
Google or X on every visit to the account page, which names the visitor to the provider
for no benefit. Storing plus re-serving also means the picture survives Google rotating
its CDN URL. So if anyone is tempted to "simplify" this back to hotlinking once the CSP is
live — don't; and if the CSP is never deployed, the arrangement costs nothing but the
proxy block above.

`style-src 'unsafe-inline'` is there because Tailwind + React inject style
attributes. Drop it if you can build without that.

### Static pages: no inline script, and no cache

`public/` is copied into `dist/` verbatim, so `/about/` is served by the same policy as
the app. Two rules follow, and both were learned the hard way on 2026-10-23:

1. **No inline `<script>` and no `on*=` attribute in any HTML under `public/`.** Both are
   refused by `script-src 'self'`, silently. The about page kept its whole behaviour —
   including the observer that reveals its text — in one inline block, so the day the
   policy went live the page rendered as empty colour panels. `scripts/check-web-bundle.mjs`
   now fails the build if a built HTML file carries either.
2. **These filenames carry no content hash** (`about.js`, `about-boot.js`), so their cache
   headers have to be explicit. Origin without `Cache-Control` gets Cloudflare's default
   TTL, and then a fix does not reach the user who needs it:

       # inside the site's `route { … }` block
       @about_page path /about /about/ /about/index.html /about/en /about/en/ /about/en/index.html /about/*.js
       header @about_page Cache-Control "no-cache, no-store, must-revalidate"
       header @about_page Pragma "no-cache"
       header @about_page Expires "0"

   **`no-store` is the load-bearing word.** A plain `no-cache, must-revalidate` is
   rewritten by the zone's Browser Cache TTL to `max-age=7200, must-revalidate` — verified
   on the live site — so the edge keeps serving the old bytes. The same three headers on
   the worker names get `cf-cache-status: BYPASS`; that is the signal to look for. Images
   are deliberately outside the matcher: they are ~3.5 MB and should stay cached.


If the comment service's block for `api.kiramyao.com` uses a bare `handle { ... }`
catch-all, **you must merge rather than add**: Caddy refuses two blocks for the same
hostname with overlapping matchers, and the HRT block has to sit alongside it in the
same site block. Check with:

```bash
grep -n "api.kiramyao.com" /etc/caddy/Caddyfile
```

Then:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

---

## 4. Build and deploy the web app

```bash
cd /path/to/repo
# The prefix is part of the API base URL the app calls, so it belongs in this value.
# `npm run build` refuses to finish without it, so a bare `vite build` cannot ship a
# signed-out app by accident — see the note below.
VITE_API_ORIGIN=https://api.kiramyao.com/hrt npm run build:release
# postbuild copies the signed APK from releases/ into dist/android/ and verifies
# its SHA-256 against public/android/latest.json. Do not put the APK under
# public/android/: an Android build would bundle the APK inside another APK.
ls -lh dist/android/latest.json dist/android/*.apk
# NOT `--delete`: the build does not contain public/ocr/ (that directory is generated
# by the asset script, and this build skips it), so deleting would take the live OCR
# models with it. Copy over the top instead.
sudo rsync -a dist/ /srv/hrt-web/

# Copying over the top means nothing is ever *removed*, so the service-worker files
# accumulate: every deploy leaves its `sw-<sha>.js` behind, and by 2026-09-23 the web
# root held 47 of them. They are tiny (188 KB total) and stale ones are harmless —
# a browser only fetches the worker its own registration names, which may be any
# older name.
#
# ORDER MATTERS. Overwrite the old names with the NEW worker's bytes FIRST, prune
# second — never the reverse. A client registered against `sw-6cf90c3.js` only ever
# re-reads that URL; if you delete it, the browser drops the registration and the
# client is stranded on its old build (the same trap the bare `/sw.js` note below
# describes). Overwriting makes the bytes differ, which is the one thing that makes
# a browser install the new worker. Pruning after the overwrite is then safe only
# for names no client can still hold — in practice, keep the overwrite and skip the
# prune entirely unless the directory size becomes a real problem.
cd /srv/hrt-web
NEW=$(grep -o 'sw-[a-f0-9]*\.js' index.html | head -1)   # the worker this deploy ships
for f in sw-*.js; do
  [ "$f" = "$NEW" ] && continue    # guard: the first iteration would otherwise be a self-copy
  cp -f "$NEW" "$f"
done

# Keep the BARE `/sw.js` alive, and refresh its contents rather than deleting it.
# Clients from before commit 01366ea registered that path; deleting the file does not
# retire them, it strands them. Overwriting it with the current worker is what lets
# those clients update: the bytes change, the browser installs it, and every later
# deploy reaches them through the hashed name.
cp -f "$NEW" sw.js

# Every worker path must now serve identical bytes, or a client holding an un-refreshed
# name stays behind:
#   md5sum sw-*.js sw.js | awk '{print $1}' | sort -u | wc -l    # must print 1
```

**Purge the worker URLs at Cloudflare after every deploy that changes them.** The
`no-cache` header above only governs *future* responses; a copy already sitting at the
edge keeps being served for its remaining TTL (4h here) no matter what the origin now
says. Since the header was only added on 2026-09-24, every worker URL cached before
that still needs one purge — after which the `no-cache` header keeps them out of the
edge, and later deploys need this only for the *new* `sw-<sha>.js` name if it was
somehow fetched before the header took effect.

```bash
ZONE=6e55a37a88282e92bbe6fe8b9d3fc5f8   # kiramyao.com
TOKEN=$(grep -oE 'cfat_[A-Za-z0-9_-]+' ~/Downloads/cloudflarewrite.txt)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  "https://api.cloudflare.com/client/v4/zones/$ZONE/purge_cache" \
  --data '{"files":["https://hrt.kiramyao.com/sw.js"]}'
```

Verify per path through Cloudflare — `cf-cache-status` must read `BYPASS` (or `MISS`,
never `HIT`) and `Cache-Control` must carry `no-cache`, on **every** worker name the
web root holds, plus the bare `/sw.js`. Checking only the name `index.html` currently
references misses exactly the old names a stranded client is registered against:

```bash
for u in sw.js sw-*.js workbox-*.js firebase-messaging-sw.js; do
  printf '%-26s ' "$u"
  curl -sI "https://hrt.kiramyao.com/$u" | grep -iE 'cache-control|cf-cache-status' | tr -d '\r' | paste -sd' | '
done
```

Confirm the non-worker paths are *still* cacheable — the fix is scoped to the worker,
and a regex that accidentally swallows `assets/*` would trade one bug for a bandwidth
one: `curl -sI https://hrt.kiramyao.com/assets/<hash>.js | grep -i cache-control`
should still show `max-age=14400`.

**Take a rollback copy of both halves before you replace them.** The web root is
cheap (`tar -czf /srv/backup/hrt-web-$(date -u +%Y%m%d-%H%M%S).tar.gz -C /srv/hrt-web .`)
and so is the server bundle, but only if you make it *first* — and the bundle is the
one that gets forgotten, because `/srv/hrt/dist/` already looks like it is full of
backups. It is: the convention is `index.cjs.bak-<label>-<timestamp>`, written before
the install that replaced it. Overwriting `index.cjs` without adding one leaves no
staged way back, and rebuilding an old commit is a slower path than a `cp`.

**The server bundle is CommonJS, and one flag in it is load-bearing.** `npm run build`
runs esbuild with `--format=cjs` and `--define:import.meta.url=__filename`, because
`src/db.ts` reads `import.meta.url` and a CJS output has no such thing. Drop the
`--define` and the bundle still builds without a word, then dies at startup inside
`path.isAbsolute(undefined)` with `ERR_INVALID_ARG_TYPE` and crash-loops the unit — so a
routine `systemctl restart` turns into a 502 that reads like a database or ownership
problem. `npm run build` therefore ends in `scripts/check-bundle.mjs`, which fails if
`dist/index.cjs` emits `import_meta` or has lost `var modulePath = __filename;`.

`VITE_API_ORIGIN` is read by `src/services/apiClient.ts`. Without it the requests go
same-origin and every API call from `hrt.` would 404 against the static host.

**Do not skip that variable, and do not trust a green build to tell you.** It is the
one setting whose failure is silent in a way that looks like something else entirely.
Build without it and the site still loads and still looks right; the only symptom is
behavioural — **the「使用 X 继续」button disappears, with no error anywhere.** That is
because `CoreAuthForm` decides whether to offer X by fetching `/health` and reading
`x_login`; against the static host that request 404s, an unreadable answer is treated
as "not configured", and the button is simply not rendered. Every other route keeps
working, so it reads as a broken X app rather than a build mistake.

**The web build now checks its own output too**, mirroring the server's
`check-bundle.mjs`. `npm run build` ends in `scripts/check-web-bundle.mjs`, which fails
if `dist/assets/index-*.js` has no absolute `VITE_API_ORIGIN`. This is not belt-and-
braces: on 2026-09-22 three deploys went out built with a bare `npx vite build`, the
variable was left off each time, and the live app asked the web host for its own API —
so **the whole app behaved as signed out** while the site loaded perfectly. A missing
flag and a broken deployment are indistinguishable from the outside, which is exactly
why the build has to say so rather than the reader having to notice.

There is deliberately **no way to opt out**. An app and its API on one origin still call
`/hrt/auth/account`, and that `/hrt` lives *inside this value* — so omitting the variable
drops the prefix as well, and the app asks its own host for its API and receives the SPA
shell. That is the same outage arriving through the flag that was supposed to prevent it.

If you are unsure how a bundle was built:

```bash
grep -l 'api\.kiramyao\.com/hrt' dist/assets/*.js   # must print at least one file
```

No output means it was built without the origin. `dist/` is not tracked, so this
never appears as a diff — there is no commit to review that would catch it. It was
missed once during the 2026-09-18 deployment for exactly that reason.

---

## 4b. Build, sign and publish the Android APK

The Android app polls `https://hrt.kiramyao.com/android/latest.json` on launch and
offers whatever `apk` it names. Two files make up a release, both served by Caddy (not
the SPA — see the `/android/*` handler in §3):

    /srv/hrt-web/android/latest.json
    /srv/hrt-web/android/KiraHRT-<version>-release.apk

**The client only updates on a version bump.** `checkNativeUpdate` compares semver
(`isNewer`), so re-publishing the *same* version never reaches an installed device — it
must be a new `version`/`versionCode`, or a manual reinstall.

### Bump the version first

Three places, and they must agree: `package.json` `version`, `src-tauri/tauri.conf.json`
`version` (that file is gitignored — the bump lives only in the worktree), and
`public/android/latest.json` `version` + `versionCode` (`vX.Y.Z` → `X000YZ`, e.g.
1.0.4 → 1000004). Leave latest.json's `sha256` alone until the signing step prints the real
one.

### Build the APK (arm64 only — this is what ships)

No Android SDK env vars are set on a dev box; export them per shell. `ANDROID_HOME` is
`$LOCALAPPDATA/Android/Sdk`, `NDK_HOME` is its `ndk/<version>`, `JAVA_HOME` is the JDK 17
install. `build:android` runs `check-web-bundle.mjs` at the end, so `VITE_API_ORIGIN`
is mandatory here too or the android build fails at that check:

```bash
export ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"
export NDK_HOME="$LOCALAPPDATA/Android/Sdk/ndk/27.0.12077973"
export JAVA_HOME="/c/Program Files/Java/jdk-17"
export VITE_API_ORIGIN=https://api.kiramyao.com/hrt
# Share links copied from the app are built against this origin. Unset, the WebView
# resolves them against window.location.origin — https://tauri.localhost — and every
# link a phone hands out is dead.
export VITE_PUBLIC_ORIGIN=https://hrt.kiramyao.com
export PATH="$JAVA_HOME/bin:$PATH"
node_modules/.bin/tauri android build --apk --target aarch64   # ~5 min
```

The frontend is embedded at `beforeBuildCommand` time. **Edits made after the build
starts are silently absent** — finish all source changes, then build, then sign. Build the
universal target and the APK is 4× the size; ships arm64.

`src-tauri/` and `src-tauri/gen/` are gitignored, so a fresh checkout or a re-run of
`tauri android init` has no Firebase config. Copy the Android app's
`google-services.json` (project `hrt-kiramyao`, package `com.kiramyao.hrt`) to
`src-tauri/gen/android/app/google-services.json` before building — the
`com.google.gms.google-services` plugin that `scripts/patch-android-theme.mjs` adds fails
the build without it. It is not committed.

Output (unsigned): `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`.

### Sign it with the KiraEqual key

The release key is `~/.android/kiraequal-hrt-release.p12` (PKCS12, alias
`kiraequal-hrt`), password in the sibling `kiraequal-hrt-release-password.txt`. It is
**not** a `.jks`/`.keystore`, so a name-based search misses it. There is no gradle
`signingConfig`; sign externally. `zipalign` then `apksigner` from
`$ANDROID_HOME/build-tools/<ver>`:

```bash
BT="$LOCALAPPDATA/Android/Sdk/build-tools/36.0.0"
PW=$(cat ~/.android/kiraequal-hrt-release-password.txt)
"$BT/zipalign" -f -p 4 <unsigned>.apk /tmp/aligned.apk
"$BT/apksigner" sign --ks ~/.android/kiraequal-hrt-release.p12 --ks-type PKCS12 \
  --ks-key-alias kiraequal-hrt --ks-pass "pass:$PW" --key-pass "pass:$PW" \
  --out releases/KiraHRT-1.0.4-release.apk /tmp/aligned.apk
```

build-tools 36.0.0's `apksigner` has **no `--idsig` option** — sign straight to
`releases/`, no `.idsig`. The certificate SHA-256 must match the live APK or the new
build will not install over the existing app (it is `4d5837f8…` for this key).

**How the install itself is offered (the `HrtUpdate` bridge).** The in-app update is not
`openUrl` — handing an `.apk` URL to the browser only *downloads* the file and never offers
to install it (the 1.0.3→1.0.4 bug: "tap update, jump away, nothing happens"). Instead
`scripts/MainActivity.kt` exposes an `HrtUpdate` JavascriptInterface that fetches the APK
into the app cache, serves it through the FileProvider in the manifest, and fires
`ACTION_VIEW` with `application/vnd.android.package-archive` — the system installer prompt.
That needs **`android.permission.REQUEST_INSTALL_PACKAGES`**, which
`scripts/patch-android-theme.mjs` declares into the gitignored gen/ manifest on every build
(an in-place edit there would not survive `tauri android init`). On Android 8+ the first
install also needs the per-app "install unknown apps" toggle; the bridge detects that,
opens the settings screen, and reports a `permission` state the JS retries from.

Because the fix lives in the *installed app's* code, a device still running a build from
before it must install the new APK **once, by hand** (download from the website, open it) —
an in-app tap on the broken build does nothing by definition. In-app updates work from
1.0.5 onward.

### Update latest.json, then publish

Put the real APK SHA-256 into `public/android/latest.json` (`sha256`, uppercase) and the
release `notes`. Then commit and push (**commit first** — the SW filename derives from
HEAD). `npm run build` runs `prepare-android-release.mjs`, which copies the signed APK
from `releases/` into `dist/android/` and asserts its SHA-256 equals the manifest's. Do
**not** hand-place the APK under `public/android/` — an Android build would bundle the APK
inside another APK.

```bash
sha256sum releases/KiraHRT-1.0.4-release.apk   # paste into latest.json
VITE_API_ORIGIN=https://api.kiramyao.com/hrt npm run build:release
ls -lh dist/android/latest.json dist/android/*.apk
```

Upload the **APK first, then latest.json**, into `/srv/hrt-web/android/` — a device that
asks for the manifest and is pointed at an APK not yet on the box downloads a 404:

```bash
scp -O -i <key> dist/android/KiraHRT-1.0.4-release.apk dist/android/latest.json \
  ubuntu@161.33.157.62:/tmp/
ssh -i <key> ubuntu@161.33.157.62 "sudo mkdir -p /srv/hrt-web/android && \
  sudo mv /tmp/KiraHRT-1.0.4-release.apk /tmp/latest.json /srv/hrt-web/android/"
```

**Purge both URLs at Cloudflare, and verify the BYTES, not just the header.** CF caches a
`/android/*` path's earlier SPA-fallback `text/html` 200 for its TTL, so `curl -I` can
read a clean type while the body is HTML. The `.apk` must be
`application/vnd.android.package-archive` with `cf-cache-status: BYPASS`, and the first
bytes must be the ZIP magic `504b` (`PK`), not `<!`:

```bash
ZONE=6e55a37a88282e92bbe6fe8b9d3fc5f8
TOKEN=$(grep -oE 'cfat_[A-Za-z0-9_-]+' ~/Downloads/cloudflarewrite.txt)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  "https://api.cloudflare.com/client/v4/zones/$ZONE/purge_cache" \
  --data '{"files":["https://hrt.kiramyao.com/android/KiraHRT-1.0.4-release.apk","https://hrt.kiramyao.com/android/latest.json"]}'

curl -sI "https://hrt.kiramyao.com/android/KiraHRT-1.0.4-release.apk" | grep -iE 'content-type|cf-cache-status'
curl -s --range 0-1 "https://hrt.kiramyao.com/android/KiraHRT-1.0.4-release.apk" | xxd   # want 504b
curl -s "https://hrt.kiramyao.com/android/latest.json?cb=$RANDOM" | head            # new version/sha256
```

Finally, hash the downloaded APK and compare it to latest.json's `sha256` — whichever the
client fetches is the one the manifest must describe.

---

## 5. Verifying a deployment

```bash
# 1. Liveness, mount, and whether X login is configured.
curl -s https://api.kiramyao.com/hrt/health
#  -> {"ok":true,"service":"hrt","mount":"/hrt","x_login":false}

# 2. The prefix is enforced: the same paths outside it must NOT be served.
curl -s -o /dev/null -w '%{http_code}\n' https://api.kiramyao.com/health   # not 200
curl -s -o /dev/null -w '%{http_code}\n' https://api.kiramyao.com/hrtx/health  # not 200

# 3. The comment service still works (nothing here shadowed it).
curl -s https://api.kiramyao.com/comments/health

# 4. CORS allows exactly the app origin.
curl -sI https://api.kiramyao.com/hrt/health -H 'Origin: https://hrt.kiramyao.com' | grep -i access-control-allow-origin
curl -sI https://api.kiramyao.com/hrt/health -H 'Origin: https://evil.example' | grep -i access-control-allow-origin || echo "correctly refused"

# 5. Registration returns a session at once — there is no second factor to confirm.
curl -s https://api.kiramyao.com/hrt/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"smoketest","password":"a-smoke-test-password"}'
#  -> 201 {"user_id":"…","username":"smoketest","token":"ks_…"}

# 6. The public aggregate. Needs no token, and the body must be counts only —
#    no ids, no usernames, nothing per-account. If this ever returns a row-shaped
#    value, the privacy claim in ARCHITECTURE.md is false.
curl -s https://api.kiramyao.com/hrt/stats
#  -> {"ok":true,"users":{...},"records":{...},"deletions":{...},"generated_at":"..."}

# 6. The callback path reaches this service, not the comment service.
curl -sI 'https://api.kiramyao.com/hrt/auth/x/callback?code=x&state=y' | head -3

# 7. The Privacy Policy link resolves to a real document, and the home page still links
#    it. This is what a URL checker sees: the app subdomain has a shell that returns 200
#    for anything, so a 200 from it proves nothing — the policy is on kiramyao.com now.
curl -sI https://kiramyao.com/privacy | head -1                     # expect 200
curl -s https://hrt.kiramyao.com/ | grep -c "Kira HRT Tracker"      # >= 1
curl -s https://hrt.kiramyao.com/ | grep -c "kiramyao.com/privacy"  # >= 1, the link

# 8. One provider sign-in still ends in a session, not a dead URL: the callback hands
#    the browser a one-time code, and the exchange turns it into a session.
curl -s https://api.kiramyao.com/hrt/auth/google/start | head -c 120

# 9. The avatar route is proxied on the WEB host, not answered by the SPA shell.
#
#    This is the check the 2026-09-22 migration went without, and the one that fails
#    silently: `img-src 'self'` means the app can only load a picture from its own
#    origin, so `/auth/avatar/*` on `hrt.kiramyao.com` must reverse-proxy to the API.
#    Drop the block and every avatar disappears with nothing in any log — the request
#    is answered by `try_files … /index.html`, a 200 `text/html`, which is a valid
#    response to everything and therefore proves nothing on its own. The content type
#    is what distinguishes them: a working proxy answers `image/*` (or 404 JSON for an
#    unknown id), the broken one answers `text/html`.
#
#    Use a real uuid of an account that has a picture — the route only matches the
#    36-character form, so a made-up id 404s for a second reason.
curl -sI https://hrt.kiramyao.com/auth/avatar/<a-uuid-with-an-avatar> \
  | grep -iE 'HTTP/|content-type|content-location'
#  -> 200, image/*, and content-location naming /auth/avatar/<id>
#     `content-location` containing a literal `{…}` means the placeholder did not
#     resolve (pre-2.7 Caddy); the picture would load from the API host instead and be
#     blocked by `img-src 'self'`.

# 10. Turnstile is wired at BOTH ends, if the deployment asks for it.
#
#     Two independent settings have to agree, and each one failing looks like the
#     other from the browser: the sitekey's Hostname Management list in the Cloudflare
#     dashboard must contain this app's hostname, and `TURNSTILE_HOSTNAMES` in the
#     server `.env` must contain it too. If the dashboard omits it the widget renders
#     an empty box, issues no token, and the register button stays disabled forever
#     with no error shown — which is exactly "the button greys out and nothing
#     happens". The server half is invisible until a token is actually presented.
#
#     The sitekey is public and ships in the web build; only the secret lives here.
#     `/hrt/health` does not report Turnstile either way, so this one is on the
#     deployer: after moving hosts, open the dashboard and add the new hostname.
#     A registration with no token must be refused when it is on:
curl -s -o /dev/null -w '%{http_code}\n' https://api.kiramyao.com/hrt/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"smoketest2","password":"a-smoke-test-password"}'
#  -> 403 (Turnstile on and a token is required)   201 (Turnstile off — both ends must agree)
```

For step 8, the browser half needs a real Google account: sign in with Google, confirm
you land back in the app signed in, then `POST /hrt/auth/google/exchange` is what the
app calls with the `code` from the URL.

---

## 6. Operations

**Backups.** The records themselves are sealed under each account's own DEK, wrapped by
the KMS master key. A database restore without KMS access is a database full of
ciphertext. No master key exists on this box: every unwrap is an audited OCI KMS API
call, so wherever the database is restored, the OCI vault, its key and this instance's
IAM path to them must come along.

**Rotating the master key happens in OCI, not here.** Rotate the KMS key in the OCI
console and the service keeps working — old key versions remain decryptable, so no
data is re-wrapped and nothing is destructive. There is no second key on the box to
rotate: the old `SERVER_DEK_KEY` scheme (and the systemd-creds setup that carried it)
is gone entirely.

**A lost password.** There is no recovery key, no self-service reset, and no admin
endpoint. What makes it survivable is the server wrapper: the deployment holds a copy of
every account's data key, so a forgotten password is a credentials problem rather than a
data problem. The route back runs through the provider legs rather than through a
break-glass endpoint:

1. **A linked provider.** Sign in with X or Google. `completeProviderSignIn` opens a real
   session from the server wrapper, and `POST /auth/credentials/bind` then sets a new
   account name and password. The records open throughout; nothing is re-encrypted.
2. **A password-only account.** The operator inserts an `oauth_accounts` row naming a
   provider identity the operator controls — `(user_id, provider, provider_user_id)` — then
   signs in through that provider's normal leg. The `login` purpose in
   `completeXCallback` / `completeGoogleCallback` looks the link up and does not check for
   a password, `completeProviderSignIn` opens a session from the server wrapper, and
   `POST /auth/credentials/bind` then sets a new password. That is a deliberate act with
   database access, and it is worth saying out loud what it implies: **anyone who can
   write to the database can add a provider link and take the account over.** That is the
   same property as the wrapper itself — the server holds a key that opens every account —
   not a separate weakness.
3. **What does not work.** Changing `users.password_hash` by hand leaves the account
   broken rather than recovered: the DEK is wrapped under a key derived from the password,
   so a new hash with an old wrapper opens nothing.

**An X or Google ban.** The user signs in with their username and password; the
provider link is one row in `oauth_accounts` and can be removed from the account page.
This is why a provider-created account is forced to bind a fallback credential before
it can store anything — records calls answer `403 account_incomplete` until it does.

**Audit queries:**

```sql
SELECT kind, count(*) FROM auth_events GROUP BY kind ORDER BY 2 DESC;
-- Locked accounts: an attack in progress, or a user who mistyped.
SELECT username, failed_unlocks, locked_until FROM users WHERE locked_until > now();
-- Accounts created through a provider that never bound a fallback credential.
SELECT u.username, o.provider, u.created_at
  FROM users u JOIN oauth_accounts o ON o.user_id = u.id
 WHERE u.password_hash IS NULL ORDER BY u.created_at;
```

**Provider avatars.** The picture is copied from the provider once, at link/sign-in
time, into `oauth_accounts.avatar_image` (png/jpeg/webp, capped at 256 KiB, plus
`avatar_content_type` and `avatar_fetched_at`). `avatar_url` is kept alongside it as the
record of where the copy came from, and is never rendered. `GET /auth/avatar/:userId`
on this service re-serves the bytes; the web app's Caddy block proxies that route onto
`hrt.kiramyao.com` so the browser's `img-src 'self'` permits it — see §3.

The route is **unauthenticated by design**: an `<img src>` cannot carry an
`Authorization` header, and the id in the URL is an opaque uuid. The consequence is worth
stating plainly rather than discovering: anyone who knows a user's id can fetch that
user's picture. It is a picture the user chose to publish on X or Google, so the exposure
is small but not zero. Closing it means signing each image URL and rotating that
signature, which costs a request per rotation — do it if avatars ever need to be private.
Avatars are included in account deletion by the existing `ON DELETE CASCADE`; there is no
second store to clean up.

A failed fetch is never allowed to fail a sign-in: a 404, a timeout, an HTML error page
or a body over the cap all leave the account with no picture, which is the state it was
in before this feature existed. To audit what was actually captured:

```sql
SELECT provider, count(*) FILTER (WHERE avatar_image IS NOT NULL) AS with_picture,
       count(*) AS links
  FROM oauth_accounts GROUP BY provider;
-- A picture whose source URL is gone is a copy we can no longer refresh.
SELECT user_id, provider, avatar_url FROM oauth_accounts
 WHERE avatar_image IS NULL AND avatar_url IS NOT NULL;
```

**Retired tables and columns.** Five tables have been dropped and `schema.sql` carries
the `DROP`s: `medication_events` and `lab_results` (replaced by `records`, and read by
nothing since MCP moved onto it), `totp_backup_codes` plus the three `users.totp_*`
columns (no second factor), and `webauthn_credentials` / `webauthn_challenges` (no
passkeys). They applied on the deploy that removed their last reader, so there is
nothing left to do by hand — `scripts/check-table-ownership.sql` prints any that are
still present, and expects none. If you ever need to drop one by hand, a `DROP` on a
table `hrt` already owns needs no ownership fix, but run the probe afterwards anyway.

The same drop ran for **one column**, and it is worth checking separately because it
lived on `users` rather than in a table of its own: `users.privacy_mode` and its
`users_privacy_mode_check` constraint. The column chose between the two privacy modes,
and there is one arrangement now — every account carries the server wrapper. It is
dropped unconditionally, so an upgrade needs no step here. Confirm afterwards with

```sql
SELECT count(*) FROM users WHERE encryption_metadata -> 'wrappers' -> 'server' IS NULL;
-- 0 for every account created since registration started writing the wrapper.
-- A non-zero count is accounts that predate it: a password unlock adds the wrapper,
-- and until then such an account cannot be read through a durable `hrt_` token.
SELECT count(*) FROM information_schema.columns
 WHERE table_name = 'users' AND column_name = 'privacy_mode';
-- 0. Any other value means this migration did not run.
```


---

## 7. Changing the prefix later

`BASE_PATH` is the only place the prefix lives, but changing it is not free:

1. Stop the service.
2. Update `BASE_PATH`, `X_REDIRECT_URI`, the proxy routes, and `VITE_API_ORIGIN`.
3. Update the portal's Callback URI — X rejects a mismatch with `redirect_uri`
   errors that do not name the field.
4. Rebuild the web app.

`X_REDIRECT_URI` and the portal value must agree exactly, so change both in the same
step. There is no migration needed for stored data; no row records a URL.

---

## 8. Licence status of the algorithm code

**Resolved by reimplementation (2026-10-23).** The algorithm was the one part of
this repository with no licence grant. It is now this project's own code: the
closed-form kernels were rewritten from the compartment ODEs in
`src/pk/kernels.ts`, including the copies that lived in the vendored engine. The
non-commercial grant is no longer a condition on the deployment.

### The upstreams, and what each grants

| Repository | Role | Licence |
|---|---|---|
| `xunxunProjects/Oyama-s-HRT-Tracker` | the app code this project forks | **MIT** |
| `LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test` | model design only; no code ships | **no licence file; none needed** |
| `TransmtfTeam/Transmtf-HRT-Tracker` | backup-format interoperability and gel parameter reference (former vendored PK engine retired) | **MIT** |

The model grant is **not** recorded as a permission here because nothing from that
repository is distributed any more. What remains is credit: the compartment design is
Mihari's, and `README.md` / `THIRD-PARTY-LICENSES.md` say so.

### What changed, and how it was checked

- `src/pk/kernels.ts` derives each solution from `x(0)`, `x'(0)` and `x''(0)` rather
  than transcribing a partial fraction. Repeated rates are exact confluent bases, not
  an epsilon nudge.
- The unified built-in engine (`logic.ts` + `shared/gelModel.ts`) calls `src/pk/kernels.ts` directly (the former vendored Transmtf engine has been retired and removed).
- The kernel-level harness (`E:\HRT_others\pk-clean-room`) compares 1568 frozen
  points: distinct-rate curves are unchanged to the harness floor; where the old code
  nudged or zeroed a coincident rate, RK4 agrees with the rewrite.
- An app-level snapshot (125 runs: 69 scenarios across both engines, minus the
  testosterone scenarios the vendored engine refuses) reproduces every curve except
  one known case — TE injection, whose shipped `k1_fast` and `t_kClearInj` are both
  0.035/h — where the old value was 9e-6 from the ODE solution and the new one
  1.4e-14.
- Typecheck and production build pass.

### Commercial use

There is no non-commercial clause left to honour. The GPL-3.0 obligations are the
only ones that attach to the app's own code; the Featherline-derived backup reader is
what makes the licence GPL rather than MIT.
