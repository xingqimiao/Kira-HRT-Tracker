<p align="center">
  <img src="docs/screenshots/en-hero.png" alt="Kira HRT Tracker — overview, add-a-dose, and history screens" width="100%" />
</p>

<div align="center">

# Kira HRT Tracker

Hormone Kinetics, Calibrated to You // 激素曲线，为你校准

[简体中文](README.md) | English

[![GitHub release](https://img.shields.io/github/v/release/xingqimiao/Kira-HRT-Tracker?label=release)](https://github.com/xingqimiao/Kira-HRT-Tracker/releases)
[![License](https://img.shields.io/github/license/xingqimiao/Kira-HRT-Tracker)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/xingqimiao/Kira-HRT-Tracker?style=social)](https://github.com/xingqimiao/Kira-HRT-Tracker/stargazers)
[![Platform](https://img.shields.io/badge/platform-Web%20%C2%B7%20PWA%20%C2%B7%20Android-6750A4)](https://hrt.kiramyao.com)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-0F766E)](server/MCP.md)

[Open Web App](https://hrt.kiramyao.com)
·
[Download](#download)
·
[Screenshots](#screenshots)
·
[Features](#features)
·
[PK Model](#pharmacokinetic-model-and-calibration)
·
[MCP](#ai-assistants-mcp)
·
[Self-hosting](#self-hosting)
·
[Status](https://status.kiramyao.com)

</div>

## Overview

**Log HRT doses and blood tests → estimate a hormone-level curve with a population pharmacokinetic model → calibrate it to your own lab results → let an AI assistant read and write the same records over MCP.**

Built by **[KiraEqual](https://kiramyao.com)** ([About page](https://hrt.kiramyao.com/about/en/)), Kira HRT Tracker runs one shared Application Core behind its web app, Android app, and MCP server, with incremental cloud sync and per-account encryption. No third-party analytics, no ads — and it works completely offline without an account.

> [!WARNING]
> Estimates come from a **population pharmacokinetic model**, not a blood test, and **must not be used to decide a dose**. Always rely on clinic lab reports for real levels.

## Download

> [!TIP]
> - **Web / PWA**: Open [hrt.kiramyao.com](https://hrt.kiramyao.com) directly in any browser (offline-capable PWA); also hosts the Android APK and update manifest.
> - **Android (GitHub Releases)**: Download the standard APK from [Latest Release](https://github.com/xingqimiao/Kira-HRT-Tracker/releases/latest) (includes FCM catch-up & in-app updater, release notes, and SHA-256).
> - **F-Droid channel**: No Firebase, no self-updater — updates managed by the store (submission in review). Both Android builds share the same signing key and can install over each other.
> - **Self-hosting (Docker Compose v2)**: [Download self-host bundle](https://github.com/xingqimiao/Kira-HRT-Tracker/releases/download/self-host-v2.7.5/kira-hrt-self-host-2.7.5.tar.gz) for Linux `amd64` / `arm64` — see [Self-hosting](#self-hosting) below.

For a user-focused guide and FAQ, see the [About page](https://hrt.kiramyao.com/about/en/) (repo copy: [`docs/about.en.md`](docs/about.en.md)).

## Screenshots

<table>
  <tr>
    <td width="33%" align="center">
      <img src="docs/screenshots/en-1-overview.png" width="240" alt="Overview" />
    </td>
    <td width="33%" align="center">
      <img src="docs/screenshots/en-2-add-dose.png" width="240" alt="Add a dose" />
    </td>
    <td width="33%" align="center">
      <img src="docs/screenshots/en-4-history.png" width="240" alt="History" />
    </td>
  </tr>
  <tr>
    <td align="center"><strong>Overview</strong><br><sub>Current level, target range, 3-day / 30-day / all-time curve</sub></td>
    <td align="center"><strong>Add a dose</strong><br><sub>Route, compound, dose, and quick templates</sub></td>
    <td align="center"><strong>History</strong><br><sub>Full timeline grouped by dose-day boundary</sub></td>
  </tr>
  <tr>
    <td width="33%" align="center">
      <img src="docs/screenshots/en-5-checkup.png" width="240" alt="Checkup" />
    </td>
    <td width="33%" align="center">
      <img src="docs/screenshots/en-6-add-lab.png" width="240" alt="Add a lab result" />
    </td>
    <td width="33%" align="center">
      <img src="docs/screenshots/en-9-settings.png" width="240" alt="Settings" />
    </td>
  </tr>
  <tr>
    <td align="center"><strong>Checkup</strong><br><sub>Measured values, error factor, re-check reminders</sub></td>
    <td align="center"><strong>Add a lab result</strong><br><sub>Estradiol, testosterone, or monitoring bloods</sub></td>
    <td align="center"><strong>Settings</strong><br><sub>Model, plans, reminders, data, and licences</sub></td>
  </tr>
</table>

## Features

- **Logging** — injections, oral, sublingual, gel, patches (with wear duration and removal links), subcutaneous pellets, and testosterone nasal gel; lab results and monitoring bloods (liver, potassium, etc.); subjective journal; quick templates; batch add; configurable **dose-day boundary** and timeline range filter.
- **Estimation & calibration** — line and OHLC curves (with pinch and `Ctrl+wheel` zoom); 4 calibration estimators (Off / MIPD / EKF / OU-Kalman) with live preview; per-route calibration isolation (injection / oral & sublingual / transdermal, on by default and toggleable); unified built-in PK engine with opt-in **Advanced gel modeling**.
- **Medication plans & reminders** — N times daily, every X hours, or every X days, with overdue highlights and re-check cycle prompts; 60 s web check when visible, and exact OS alarms + FCM catch-up (deduplicated) on Android.
- **On-device lab scanning** — photograph a lab report and run ONNX (PP-OCR) locally; images never leave the device.
- **Accounts, incremental sync & sharing** — username/password plus linkable X and Google sign-in; per-device session revocation; incremental cloud sync; read-only and live share links with optional expiry and password; full export and account deletion.
- **Theming, clients & i18n** — Material 3 Expressive + Google HCT colour system (curated presets, custom HCT colour picker, and opt-in Android 12+ Material You wallpaper colour); 7 lazy-loaded languages (zh-CN, zh-TW, yue, en, ja, ko, tr); offline PWA; Android app (Tauri 2 + Kotlin bridges) with biometric app lock, predictive back, and native file export.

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

*Exact options follow the in-app selector.*

## Pharmacokinetic model and calibration

The app uses a single unified, independently implemented built-in compartment PK engine:

- **Unified core**: Model design from [@LaoZhong-Mihari](https://github.com/LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test), independently implemented from the compartment ODEs (`src/pk/kernels.ts`) with published literature parameters covering estradiol, testosterone, and anti-androgens.
- **Advanced gel modeling (opt-in)**: Enable in Settings → Algorithm & model → Advanced gel modeling to record gel formulation & concentration (including imported custom gel products), coverage area, sunscreen/lotion co-application, and early wash-off time. Modeled natively in `shared/gelModel.ts` with full PK parameter override support.
- **Background E2 & per-route calibration**: Estimates a background E2 from trusted pre-dose E2 draws (median; subtracted during fitting and added back once; 0 if absent). Labs with an `unknown` analyte stay saved but are excluded from calibration. **Per-route calibration isolation** is enabled by default and can be toggled in Settings → Algorithm & model → Lab calibration.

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

**21 tools** in total (raw dose/lab reads are capped to the last 7 days; full history stays in the app). Tool discovery is public, every call requires a token, and tokens **cannot touch account identity or app display preferences**. Full reference in **[`server/MCP.md`](server/MCP.md)**.

<details>
<summary>Show all 21 MCP tools</summary>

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

</details>

## Import / export

Settings → Data management imports backups (including templates, quick doses, journal entries, and custom gel catalogues) from:

- **[Oyama's HRT Tracker](https://github.com/xunxunProjects/Oyama-s-HRT-Tracker)** JSON (including password-encrypted exports)
- **[Transmtf HRT Tracker](https://github.com/TransmtfTeam/Transmtf-HRT-Tracker)** JSON (including password-encrypted exports)
- **[Featherline](https://github.com/mkx173/Featherline)** `.hrtbackup` / `.flbackup` (including v4 keyrings) and plaintext JSON exports

Legacy backups without a lab `analyte` offer a one-time unit mapping (`pg/ml`, `pmol/l` → E2; `ng/dl`, `nmol/l` → T). Exports use a documented JSON schema: **[English spec](docs/hrt-import-export-protocol.md)** · **[Chinese guide](docs/hrt-import-export-protocol.zh-CN.md)**.

## Architecture & tech stack

```
        AI assistants (ChatGPT / Claude)         Web / Android
                      │                                │
                      │  MCP over Streamable HTTP      │  REST (Fastify)
                      └──────────────┬─────────────────┘
                                     ▼
                         ┌───────────────────────┐
                         │   Application Core    │   server/src/
                         │  AccountService       │   accounts/
                         │  MedicationService    │   core.ts
                         │  LabService           │   core.ts
                         │  TimelineService      │   core.ts
                         │  PKSimulationService  │   core.ts
                         │  MedPlanService       │   core.ts
                         └────┬─────────────┬────┘
                              ▼             ▼
                      ┌──────────────┐  ┌──────────────┐
                      │  PostgreSQL  │  │   PK engine  │
                      │ (ciphertext) │  │  logic.ts    │
                      └──────────────┘  └──────────────┘
```

> [!NOTE]
> **MCP is not the backend.** Both MCP and REST are thin adapters over the same Application Core, sharing auth resolution, validation, and PK calculation. Records are encrypted at the write layer (`user_id` and `occurred_at` are the only cleartext columns). Full design details live in **[`server/ARCHITECTURE.md`](server/ARCHITECTURE.md)**.

| Layer | Stack |
|---|---|
| Frontend | React 19 · TypeScript 7 · Vite 8 · Tailwind CSS (M3 tokens) · PWA (Workbox) |
| Native | Tauri 2.13 (`src-tauri/`) · Kotlin bridges |
| Backend | Node.js · Fastify 5 · TypeBox 1.4 · PostgreSQL 19 (raw `pg`) · REST + MCP |
| Crypto | Per-account DEK wrapped under password KEK + OCI KMS (HSM) / local master key |
| OCR & push | On-device PP-OCR (onnxruntime-web) · `AlarmManager` + FCM HTTP v1 |

## Self-hosting

Standalone **Docker Compose v2 self-hosting bundle** (Linux `amd64` / `arm64`, including multi-user accounts, cloud sync, sharing, MCP, and on-device OCR — no cloud vendor or OAuth apps required):

- **[Public server deployment](deploy/self-host/SERVER.md)** (own domain + automatic HTTPS)
- **[LAN / NAS deployment](deploy/self-host/LAN.md)** (static IP + local certificates)
- **[Maintenance, backup & upgrade guide](deploy/self-host/MAINTENANCE.md)** · **[Overview](deploy/self-host/README.md)**

Images `kira-hrt-web` and `kira-hrt-api` are pulled from GitHub Packages; custom OCI / systemd deployment lives in [the legacy deploy guide](server/DEPLOY.md).

## Local development

```bash
npm install
VITE_API_ORIGIN=http://localhost:8788/hrt npm run dev   # dev server
npx tsc --noEmit                                        # type check
VITE_API_ORIGIN=https://your-api-host/hrt npm run build # production build
```

Backend setup is in **[`server/ARCHITECTURE.md`](server/ARCHITECTURE.md)**; tests run via `cd server && npm test` (with bundled `embedded-postgres`).

<details>
<summary>Android build (Tauri 2, JDK 17+ / Android SDK 37)</summary>

```bash
export VITE_API_ORIGIN=https://api.example.com/hrt
npm run build:android
node_modules/.bin/tauri android build --apk --target aarch64
# Store channel (no FCM / no self-updater):
# HRT_NO_FCM=1 VITE_NO_SELF_UPDATE=1 --config '{"version":"2.7.5-fdroid"}'
```

</details>

## Security and privacy

- **Per-account encryption**: Every record is encrypted under its own DEK, wrapped separately under the password KEK and the deployment master key; a stolen DB dump is unreadable without key material.
- **Honest boundaries**: This project does not promise "server-side zero knowledge" — once MCP is enabled, plaintext enters the model provider's context.
- **No third-party tracking**: The public `/stats` endpoint returns counts only with no identifiers; changing a password re-wraps the DEK and revokes all tokens.

Report security issues privately via **[`SECURITY.md`](SECURITY.md)**.

## Contributors

Thanks to everyone who has contributed code, docs, and feedback:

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
  <a href="https://github.com/missuxiao" title="missuxiao">
    <img src="https://wsrv.nl/?url=github.com/missuxiao.png&w=112&h=112&fit=cover&mask=circle" width="56" height="56" alt="missuxiao" />
  </a>
</p>

## Acknowledgements

- UI and early ideas forked from **[Oyama's HRT Tracker](https://github.com/xunxunProjects/Oyama-s-HRT-Tracker)**.
- Thanks to **[@LaoZhong-Mihari](https://github.com/LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test)** for the PK model design and **[Transmtf Team](https://github.com/TransmtfTeam/Transmtf-HRT-Tracker)** for algorithmic and backup-format references.
- Dosing and monitoring references cite **[MtF.wiki](https://mtf.wiki/)** (CC BY-SA 4.0) and **[Transfeminine Science](https://transfemscience.org/)** (figures and summaries only).
- Full third-party licence list in **[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md)**.

## Licence

Licensed under **GPL-3.0-or-later** ([`LICENSE`](LICENSE)), as the backup reader derives from Featherline (GPL-3.0). Upstream notices are preserved in [`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md). The shipped PK engine is an independent implementation citing published literature, with no non-commercial restriction.
