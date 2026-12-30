# Kira HRT Tracker

**English** · [中文](README.md)

![Kira HRT Tracker — the overview, add-a-dose and history screens](docs/screenshots/en-hero.png)

**Log HRT doses and blood tests → estimate a hormone-level curve with a population
pharmacokinetic model → calibrate it to your own lab results → let an AI assistant read
and write the same records over MCP.**

One Application Core behind a web app, an Android app, and an MCP server, with cloud sync
and per-account encryption. No third-party analytics, no ads; works completely offline without an account.

Built by **[KiraEqual](https://kiramyao.com)** · [About](https://hrt.kiramyao.com/about/en/) · Service status <https://status.kiramyao.com>

> ⚠️ Estimates come from a **population pharmacokinetic model**, not a blood test, and
> **must not be used to decide a dose**. Always rely on clinic lab reports for real levels.

[Features](#features) · [Download](#download) · [Screenshots](#screenshots) · [Medication](#supported-medication) · [Models & calibration](#pharmacokinetic-model-and-calibration) · [MCP](#ai-assistants-mcp) · [Import / export](#import--export) · [Development](#local-development) · [Self-hosting](#self-hosting) · [Security](#security-and-privacy)

---

## Features

- **Logging** — injections, oral, sublingual, gel, patches (with wear duration and removal links), subcutaneous pellets, and testosterone nasal gel; lab results and monitoring bloods (liver, potassium, etc.); subjective journal; quick templates; batch add; configurable **dose-day boundary** and timeline range filter.
- **Estimation & calibration** — line and OHLC curves (with pinch and Ctrl+wheel zoom); 4 calibration estimators (Off / MIPD / EKF / OU-Kalman) with live preview; per-route calibration isolation (injection / oral & sublingual / transdermal, on by default and toggleable); unified built-in PK engine with opt-in **Advanced gel modeling** (formulation, coverage area, sunscreen/lotion co-application, early wash-off).
- **Medication plans & reminders** — N times daily, every X hours, or every X days, with overdue highlights and re-check cycle prompts; 60 s web check when visible, and exact OS alarms + FCM catch-up (deduplicated) on Android.
- **On-device lab scanning** — photograph a lab report and run ONNX (PP-OCR) locally; images never leave the device.
- **Accounts, incremental sync & sharing** — username/password plus linkable X and Google sign-in; per-device session revocation; incremental cloud sync; read-only and live share links with optional expiry and password; full export and account deletion.
- **Theming, clients & i18n** — Material 3 Expressive + Google HCT colour system (curated presets, custom HCT colour picker, and opt-in Android 12+ Material You wallpaper colour); 7 lazy-loaded languages (zh-CN, zh-TW, yue, en, ja, ko, tr); offline PWA; Android app (Tauri 2 + Kotlin bridges) with biometric app lock, predictive back, and native file export.

### Download

| Channel | Notes |
|---|---|
| [Web / PWA](https://hrt.kiramyao.com) | Ready to use in any browser; hosts the Android APK and update manifest |
| [GitHub Releases](https://github.com/xingqimiao/Kira-HRT-Tracker/releases) | Standard Android APK (with FCM catch-up & in-app updater), release notes, and SHA-256 |
| Store channel (F-Droid) | No Firebase, no self-updater — updates managed by the store (submission in review) |

Both Android builds share the same signing key and can install over each other. For a user-focused guide and FAQ, see the [About page](https://hrt.kiramyao.com/about/en/) (repo copy: [`docs/about.en.md`](docs/about.en.md)).

---

## Screenshots

| | | |
|---|---|---|
| <img src="docs/screenshots/en-1-overview.png" width="240" alt="Overview"><br><sub>**Overview** — current level, target range, 3-day / 30-day / all-time curve</sub> | <img src="docs/screenshots/en-2-add-dose.png" width="240" alt="Add a dose"><br><sub>**Add a dose** — route, drug, amount, and expected peak</sub> | <img src="docs/screenshots/en-4-history.png" width="240" alt="History"><br><sub>**History** — full timeline grouped by day</sub> |
| <img src="docs/screenshots/en-5-checkup.png" width="240" alt="Checkup"><br><sub>**Checkup** — measured values, error factor, re-check reminders</sub> | <img src="docs/screenshots/en-6-add-lab.png" width="240" alt="Add a lab result"><br><sub>**Add a lab result** — estradiol, testosterone, or monitoring bloods</sub> | <img src="docs/screenshots/en-9-settings.png" width="240" alt="Settings"><br><sub>**Settings** — model, plans, reminders, data, and licences</sub> |

---

## Supported medication

| Class | What can be recorded |
|---|---|
| Estrogen · oral / sublingual | Estradiol valerate (EV) · 17β-estradiol (E2) |
| Estrogen · gel | 17β-estradiol gel · estradiol valerate gel |
| Estrogen · injection | EV · estradiol enanthate (EN) · estradiol cypionate (EC) · estradiol benzoate (EB) · estradiol undecylate (EU) |
| Estrogen · patch / pellet | 50 / 100 / 150 / 200 µg/day patches (plus removal) · 17β-estradiol subcutaneous pellets (25 / 50 / 100 mg) |
| Anti-androgen | Cyproterone acetate (CPA) · spironolactone · bicalutamide · GnRH analogues (log only) |
| Adjuncts | Micronised progesterone · raloxifene (SERM) · anastrozole / letrozole / exemestane (AI, log only) |
| Testosterone · gel / injection / capsule / nasal / pellet | Unesterified testosterone gel · TC · TE · testosterone undecanoate injection · capsules · testosterone nasal gel (Natesto) · testosterone subcutaneous pellets (Testopel) |
| Cyclic | Medroxyprogesterone acetate (MPA) · norethisterone |
| Hair | Finasteride · dutasteride |

*The in-app list is authoritative.*

---

## Architecture

```
           AI assistant (ChatGPT / Claude)        Web / Android
                      │                                │
                      │  MCP over Streamable HTTP      │  REST (Fastify)
                      └───────────────┬────────────────┘
                                      ▼
                          ┌───────────────────────┐
                          │   Application Core     │   server/src/
                          │  AccountService        │   accounts/
                          │  MedicationService     │   core.ts
                          │  LabService            │   core.ts
                          │  TimelineService       │   core.ts
                          │  PKSimulationService   │   core.ts
                          │  MedPlanService        │   core.ts
                          └────┬─────────────┬─────┘
                               ▼             ▼
                       ┌──────────────┐  ┌──────────────┐
                       │  PostgreSQL  │  │   PK engine  │
                       │  (ciphertext)│  │   logic.ts   │
                       └──────────────┘  └──────────────┘
```

**MCP is not the backend.** Both MCP and REST are thin adapters over the same Application Core, sharing auth resolution, validation, and PK calculation. Records are encrypted at the write layer (`user_id` and `occurred_at` are the only cleartext columns). Full design details live in **[`server/ARCHITECTURE.md`](server/ARCHITECTURE.md)**.

---

## Pharmacokinetic model and calibration

The app uses a single unified, independently implemented built-in compartment PK engine:

- **Unified core**: Model design from [@LaoZhong-Mihari](https://github.com/LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test), independently implemented from the compartment ODEs (`src/pk/kernels.ts`) with published literature parameters covering estradiol, testosterone, and anti-androgens.
- **Advanced gel modeling (opt-in)**: Enable in Settings → Algorithm & model → Advanced gel modeling to record gel formulation & concentration (including imported custom gel products), coverage area, sunscreen/lotion co-application, and early wash-off time. Modeled natively in `shared/gelModel.ts` with full PK parameter override support.

The engine estimates a **background E2** from trusted pre-dose E2 draws (median; subtracted during fitting and added back once; 0 if absent). Labs with an `unknown` analyte stay saved but are excluded from calibration. **Per-route calibration isolation** is enabled by default (fitting injection, oral/sublingual, and transdermal separately so switching routes never skews another route's multiplier) and can be toggled in Settings → Algorithm & model → Lab calibration.

---

## AI assistants (MCP)

The server implements [MCP](https://modelcontextprotocol.io) over Streamable HTTP. Mint a token in the app and add it to your client:

```json
{
  "mcpServers": {
    "hrt": {
      "type": "http",
      "url": "https://your-api-host/hrt/mcp",
      "headers": { "Authorization": "Bearer hrt_..." }
    }
  }
}
```

**21 tools** (raw dose/lab reads are limited to the last 7 days; full history is in the web app):

| Read | Write / manage |
|---|---|
| `hrt_get_timeline` | `hrt_add_medication` |
| `hrt_list_medications` | `hrt_add_lab_result` |
| `hrt_list_labs` | `hrt_add_journal_entry` |
| `hrt_list_journal` | `hrt_add_dose_template` |
| `hrt_list_dose_templates` | `hrt_update_settings` |
| `hrt_predict_levels` | `hrt_update_record_time` |
| `hrt_check_advisories` | `hrt_adjust_med_plan_reminder` |
| `hrt_med_plan_status` | `hrt_delete_record` |
| `hrt_get_settings` | `hrt_create_share` |
| `hrt_reference` | `hrt_list_shares` |
| | `hrt_revoke_share` |

Tool schemas are readable anonymously; calling any tool requires a token. Tokens **cannot change account identity or switch the PK model** (web-only). Full tool reference: **[`server/MCP.md`](server/MCP.md)**.

---

## Import / export

Settings → Data management imports backups (including templates, quick doses, journal entries, and custom gel catalogues) from:
- **[Oyama's HRT Tracker](https://github.com/xunxunProjects/Oyama-s-HRT-Tracker)** JSON (including password-encrypted exports)
- **[Transmtf HRT Tracker](https://github.com/TransmtfTeam/Transmtf-HRT-Tracker)** JSON (including password-encrypted exports)
- **[Featherline](https://github.com/mkx173/Featherline)** `.hrtbackup` / `.flbackup` (including v4 keyring) encrypted backups and plaintext JSON exports

For older backups missing `analyte`, the import preview offers a one-time unit mapping (`pg/ml` / `pmol/l` → E2; `ng/dl` / `nmol/l` → T). Exports use a stable, documented JSON format — see the **[English spec](docs/hrt-import-export-protocol.md)** and **[Chinese how-to](docs/hrt-import-export-protocol.zh-CN.md)**.

---

## Tech stack

| Layer | Technology |
|---|---|
| Front end | React 19 · TypeScript 7 · Vite 8 · Tailwind CSS (M3 tokens) · PWA (Workbox) |
| Native | Tauri 2.13 (`src-tauri/`) · Kotlin bridges |
| Back end | Node.js · Fastify 5 · TypeBox 1.4 · PostgreSQL 19 (plain `pg`) · REST + MCP |
| Crypto | Per-account DEK wrapped by password KEK + OCI KMS (HSM) / local master key |
| OCR & push | On-device PP-OCR (onnxruntime-web) · `AlarmManager` + FCM HTTP v1 |

## Local development

```bash
npm install
VITE_API_ORIGIN=http://localhost:8788/hrt npm run dev   # front-end dev server
npx tsc --noEmit                                        # type-check
VITE_API_ORIGIN=https://your-api-host/hrt npm run build # production build
```

Server: see **[`server/ARCHITECTURE.md`](server/ARCHITECTURE.md)**; tests run via `cd server && npm test` (embedded Postgres).

Android build (Tauri 2, JDK 17+ / Android SDK 37):

```bash
export VITE_API_ORIGIN=https://api.example.com/hrt
npm run build:android
node_modules/.bin/tauri android build --apk --target aarch64
# Store channel (no FCM / no self-update): HRT_NO_FCM=1 VITE_NO_SELF_UPDATE=1 --config '{"version":"2.7.1-fdroid"}'
```

## Self-hosting

An independent **Docker Compose v2 distribution** (Linux `amd64` / `arm64`) includes multi-user sync, sharing, MCP, and on-device OCR without Oracle, Firebase, or third-party OAuth:

- **[Public-server deployment](deploy/self-host/SERVER.en.md)** (domain + automatic HTTPS)
- **[LAN / NAS deployment](deploy/self-host/LAN.en.md)** (fixed IP + local CA)
- **[Maintenance, backup & upgrade](deploy/self-host/MAINTENANCE.en.md)** · **[Deployment index](deploy/self-host/README.en.md)**

[Download the 2.7.1 archive](https://github.com/xingqimiao/Kira-HRT-Tracker/releases/download/self-host-v2.7.1/kira-hrt-self-host-2.7.1.tar.gz). `kira-hrt-web` and `kira-hrt-api` images pull automatically from GitHub Packages. Existing instances upgrade to 2.7.1 with `check-update` / `update` or the maintenance guide. Custom OCI/systemd notes: [`server/DEPLOY.md`](server/DEPLOY.md).

---

## Security and privacy

- **Per-account encryption** — every record is sealed under its account's DEK, wrapped by both the password KEK and the deployment master key; a stolen DB dump is unreadable without key material.
- **Honest boundary** — this is not a zero-knowledge promise: once an AI assistant (MCP) enters the path, plaintext enters the model provider's context.
- **No SQL-level reporting** — the only public aggregate is `/stats` (counts only, no identifiers); changing your password rewraps the DEK and revokes all tokens.

Report vulnerabilities privately via **[`SECURITY.md`](SECURITY.md)**.

## Upstream and credits

- UI and initial concept forked from **[Oyama's HRT Tracker](https://github.com/xunxunProjects/Oyama-s-HRT-Tracker)**.
- Thanks to **[@LaoZhong-Mihari](https://github.com/LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test)** for the PK model design and **[Transmtf Team](https://github.com/TransmtfTeam/Transmtf-HRT-Tracker)** for algorithmic extensions.
- Dosing and monitoring references cite **[MtF.wiki](https://mtf.wiki/)** (CC BY-SA 4.0) and **[Transfeminine Science](https://transfemscience.org/)** (conclusions and figures cited, content not reproduced).
- Full third-party licence list: **[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md)**.

## Contributors

Thanks to everyone who has contributed code, documentation, and feedback to this project (upstream contributors are credited in "Upstream and credits" above):

<p>
  <a href="https://github.com/xingqimiao" title="xingqimiao">
    <img src="https://wsrv.nl/?url=github.com/xingqimiao.png&w=112&h=112&fit=cover&mask=circle" width="56" height="56" alt="xingqimiao" />
  </a>
  <a href="https://github.com/YELANDAOKONG" title="YELANDAOKONG">
    <img src="https://wsrv.nl/?url=github.com/YELANDAOKONG.png&w=112&h=112&fit=cover&mask=circle" width="56" height="56" alt="YELANDAOKONG" />
  </a>
  <a href="https://github.com/tataqioko" title="tataqioko">
    <img src="https://wsrv.nl/?url=github.com/tataqioko.png&w=112&h=112&fit=cover&mask=circle" width="56" height="56" alt="tataqioko" />
  </a>
</p>

## Licence

Licensed under the **GNU General Public License, version 3 or later** ([`LICENSE`](LICENSE)), as the backup reader derives from Featherline (GPL-3.0). Upstream notices are preserved in [`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md). The shipped PK engine is an independent implementation citing published literature, with no non-commercial restriction.
