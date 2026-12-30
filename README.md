# Kira HRT Tracker

[English](README.en.md) · **中文**

![Kira HRT Tracker — 概览、新增用药与校准三个界面](docs/screenshots/zh-hero.png)

**记录 HRT 用药与化验 → 用群体药代动力学模型估算激素曲线 → 用你自己的化验结果校准 → 让 AI 助手经 MCP 读写同一份记录。**

Web 应用、Android 应用、MCP 服务端共用一套「应用内核」，云端同步、逐帐户加密；无第三方分析、无广告。不注册也可作为完整离线记录本使用。

出品 **[KiraEqual](https://kiramyao.com)** · [使用介绍页](https://hrt.kiramyao.com/about/) · 服务状态 <https://status.kiramyao.com>

> ⚠️ 估算来自**群体药代动力学模型**，不是化验结果，**不能作为用药依据**。要知道真实血药浓度只能抽血，请始终以医院报告为准。

[功能](#功能) · [下载安装](#下载安装) · [截图](#截图) · [支持的药物](#支持的药物) · [模型与校准](#两套药代动力学模型与校准) · [AI 助手（MCP）](#ai-助手mcp) · [导入 / 导出](#导入--导出) · [本地开发](#本地开发) · [自行托管](#自行托管) · [安全与隐私](#安全与隐私)

---

## 功能

- **记录**：注射 / 口服 / 舌下 / 凝胶 / 贴片（含佩戴时长与摘下关联）/ 皮下植入体 / 睾酮鼻喷、化验结果与监控项（肝功能、钾等）、体感日记、快捷模板、批量添加；支持自定义**日界线**（凌晨用药归属前一天）与时间范围筛选。
- **估算与校准**：折线 / K 线（OHLC）浓度曲线（支持双指捏合与 Ctrl+滚轮缩放）；4 种校准估计器（关闭 / MIPD / EKF / OU-Kalman）与实时预览；默认按注射 / 口服与舌下 / 经皮三类给药途径隔离校准（可开关）；内置与 Transmtf 两套 PK 引擎随时切换。
- **用药方案与提醒**：支持「每日 N 次 / 每 x 小时 / 每 x 天」三种周期、逾期高亮一键补记与复查周期提示；网页端可见时每 60 秒检查，APK 端走系统精准闹钟 + FCM 补推双重去重。
- **本机化验单识别**：拍照后完全在本机用 ONNX（PP-OCR）识别，图片不出设备。
- **账号、增量同步与分享**：用户名密码、X 与 Google 登录可互相绑定；设备会话列表可逐个注销；跨设备增量云同步；可生成带过期时间与密码的只读 / 实时分享链接；支持全量导出与彻底删号。
- **外观、多端与多语言**：Material 3 Expressive + Google HCT 配色系统（精选预设 + 自定义 HCT 调色盘，Android 12+ 可选跟随系统壁纸动态取色）；支持 7 种语言（简中、繁中、粤语、英、日、韩、土）按需加载；PWA 离线可用；Android（Tauri 2 + Kotlin 原生桥）支持生物识别应用锁、预测式返回与系统文件导出。

### 下载安装

| 渠道 | 说明 |
|---|---|
| [官网 Web / PWA](https://hrt.kiramyao.com) | 打开即用，离线可用；同目录提供 Android 包与更新清单 |
| [GitHub Releases](https://github.com/xingqimiao/Kira-HRT-Tracker/releases) | Android 标准包（含 FCM 补推与自更新），附更新说明与 SHA-256 |
| 商店渠道（F-Droid） | 无 Firebase、无自更新，由商店负责更新（上架审核中） |

两个 Android 渠道使用同一把签名密钥，可直接互相覆盖安装。更多面向使用者的说明与常见问题见 [介绍页](https://hrt.kiramyao.com/about/)（仓库内副本：[`docs/about.md`](docs/about.md)）。

---

## 截图

| | | |
|---|---|---|
| <img src="docs/screenshots/zh-1-overview.png" width="240" alt="概览"><br><sub>**概览** — 当前水平、目标范围、3 天 / 30 天 / 全部曲线</sub> | <img src="docs/screenshots/zh-2-add-dose.png" width="240" alt="新增用药"><br><sub>**新增用药** — 途径、药物、剂量与峰值预估</sub> | <img src="docs/screenshots/zh-4-history.png" width="240" alt="用药记录"><br><sub>**用药记录** — 按天分组的完整时间线</sub> |
| <img src="docs/screenshots/zh-5-checkup.png" width="240" alt="体检与化验"><br><sub>**体检与化验** — 实测值与模型误差倍率、复查提醒</sub> | <img src="docs/screenshots/zh-7-calibration.png" width="240" alt="校准"><br><sub>**校准** — 四种估计器与前向 / 回顾应用方式</sub> | <img src="docs/screenshots/zh-8-account.png" width="240" alt="账户与同步"><br><sub>**账户与同步** — 同步状态、AI 助手令牌、账号安全</sub> |

---

## 支持的药物

| 分类 | 可记录 |
|---|---|
| 雌激素 · 口服 / 舌下 | 戊酸雌二醇（EV）· 17β-雌二醇（E2） |
| 雌激素 · 凝胶 | 17β-雌二醇凝胶 · 戊酸雌二醇凝胶 |
| 雌激素 · 注射 | EV · 庚酸雌二醇（EN）· 环戊丙酸雌二醇（EC）· 苯甲酸雌二醇（EB）· 十一酸雌二醇（EU） |
| 雌激素 · 贴片 / 植入体 | 50 / 100 / 150 / 200 µg/天贴片（含「摘下」）· 17β-雌二醇皮下植入体（25 / 50 / 100 mg） |
| 抗雄激素 | 醋酸环丙孕酮（CPA）· 螺内酯 · 比卡鲁胺 · GnRH 类似物（仅记录） |
| 辅助用药 | 微粉化黄体酮 · 雷洛昔芬（SERM）· 阿那曲唑 / 来曲唑 / 依西美坦（AI，仅记录） |
| 睾酮 · 凝胶 / 注射 / 胶囊 / 鼻喷 / 植入体 | 未酯化睾酮凝胶 · 环戊丙酸睾酮（TC）· 庚酸睾酮（TE）· 十一酸睾酮注射液 · 十一酸睾酮软胶囊 · 睾酮鼻喷凝胶（Natesto）· 睾酮皮下植入体（Testopel） |
| 周期用药 | 醋酸甲羟孕酮（MPA）· 炔诺酮 |
| 毛发 | 非那雄胺 · 度他雄胺 |

*以应用内实际可选项目为准。*

---

## 架构

```
         AI 助手 (ChatGPT / Claude)            Web / Android
                  │                                  │
                  │  MCP over Streamable HTTP        │  REST (Fastify)
                  └──────────────┬───────────────────┘
                                 ▼
                     ┌───────────────────────┐
                     │   应用内核 (Core)      │   server/src/
                     │  AccountService        │   accounts/
                     │  MedicationService     │   core.ts
                     │  LabService            │   core.ts
                     │  TimelineService       │   core.ts
                     │  PKSimulationService   │   core.ts
                     │  MedPlanService        │   core.ts
                     └────┬─────────────┬─────┘
                          ▼             ▼
                  ┌──────────────┐  ┌──────────────┐
                  │  PostgreSQL  │  │   PK 引擎     │
                  │  (密文)      │  │  logic.ts     │
                  └──────────────┘  └──────────────┘
```

**核心原则：MCP 与 REST 一样，都是应用内核之上的薄适配器。** 两条路径共享同一套鉴权与服务逻辑，业务校验与曲线计算只在内核实现一次；记录在写入层加密入库，仅 `user_id` 与 `occurred_at` 为明文列。完整架构见 **[`server/ARCHITECTURE.md`](server/ARCHITECTURE.md)**。

---

## 两套药代动力学模型与校准

在「设置 → 常规设置」中可随时切换：

| 模型 | 来源 | 说明 |
|---|---|---|
| **内置（原有）** | 设计源自 [@LaoZhong-Mihari](https://github.com/LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test)，由本项目按隔室微分方程独立实现（`src/pk/kernels.ts`），参数取自公开文献 | 雌二醇 + 睾酮 + 抗雄激素 |
| **Transmtf** | [Transmtf Team](https://github.com/TransmtfTeam/Transmtf-HRT-Tracker)（MIT） | 仅建模雌二醇与两种抗雄激素，男性化模式不可选 |

两套模型在凝胶与舌下途径上曲线差异较明显，提供切换正是为了便于对照。两套引擎都会从可信的给药前 E2 化验估计背景 E2（中位数，拟合时扣除、输出时加回；无此类化验时为 0）；激素类型未确认（`unknown`）的化验记录保留但不参与拟合。默认开启**按给药途径隔离校准**（注射 / 口服与舌下 / 经皮三类独立拟合），防止切换剂型时历史倍率互相串台，可在「设置 → 算法与模型 → 血检校准」中随时切换。

---

## AI 助手（MCP）

服务端实现了 [MCP](https://modelcontextprotocol.io)（Streamable HTTP）。在应用内签发令牌后填入客户端配置：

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

共 **21 个工具**（原始用药/化验读取仅暴露最近 7 天，完整历史见 Web 端）：

| 读取 | 写入 / 管理 |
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

工具清单可匿名查看，调用均需令牌；令牌**无法修改账号身份或切换 PK 模型**（仅限 Web 端操作）。完整说明见 **[`server/MCP.md`](server/MCP.md)**。

---

## 导入 / 导出

在「设置 → 数据管理」中支持导入以下应用备份（含模板、快捷剂量、日记与自定义凝胶目录）：
- **[Oyama's HRT Tracker](https://github.com/xunxunProjects/Oyama-s-HRT-Tracker)** JSON（含密码加密导出）
- **[Transmtf HRT Tracker](https://github.com/TransmtfTeam/Transmtf-HRT-Tracker)** JSON（含密码加密导出）
- **[Featherline](https://github.com/mkx173/Featherline)** `.hrtbackup` / `.flbackup`（含 v4 密钥环）加密备份与明文 JSON 导出

旧备份缺少化验激素类型（`analyte`）时，导入预览会提供一次性按单位映射（`pg/ml`、`pmol/l` → E2；`ng/dl`、`nmol/l` → T）。导出为公开稳定的 JSON 格式；给其他应用开发者的协议文档见 **[中文指南](docs/hrt-import-export-protocol.zh-CN.md)** 与 **[英文规范](docs/hrt-import-export-protocol.md)**。

---

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | React 19 · TypeScript 7 · Vite 8 · Tailwind CSS（M3 令牌）· PWA（Workbox） |
| 原生 | Tauri 2.13（`src-tauri/`）· Kotlin 原生桥 |
| 后端 | Node.js · Fastify 5 · TypeBox 1.4 · PostgreSQL 19（原生 `pg`）· REST + MCP |
| 加密 | 逐帐户 DEK；口令 KEK + OCI KMS（HSM）/ 本地主密钥双重包裹 |
| 识别与推送 | 本机 PP-OCR（onnxruntime-web）· `AlarmManager` + FCM HTTP v1 |

## 本地开发

```bash
npm install
VITE_API_ORIGIN=http://localhost:8788/hrt npm run dev   # 前端开发
npx tsc --noEmit                                        # 类型检查
VITE_API_ORIGIN=https://your-api-host/hrt npm run build # 前端构建
```

服务端运行见 **[`server/ARCHITECTURE.md`](server/ARCHITECTURE.md)**，测试为 `cd server && npm test`（内置 embedded-postgres）。

Android 构建（Tauri 2，JDK 17+ / Android SDK 37）：

```bash
export VITE_API_ORIGIN=https://api.example.com/hrt
npm run build:android
node_modules/.bin/tauri android build --apk --target aarch64
# 商店渠道（无 FCM / 无自更新）追加：HRT_NO_FCM=1 VITE_NO_SELF_UPDATE=1 --config '{"version":"2.7.1-fdroid"}'
```

## 自行托管

提供独立的 **Docker Compose v2 自部署发行包**（支持 Linux `amd64` / `arm64`，包含多账号、云同步、分享、MCP 与本机化验单识别，无需云厂商或第三方登录账号）：

- **[公网服务器部署](deploy/self-host/SERVER.md)**（自有域名 + 自动 HTTPS）
- **[局域网 / NAS 部署](deploy/self-host/LAN.md)**（固定 IP + 本地证书）
- **[维护、备份与升级指南](deploy/self-host/MAINTENANCE.md)** · **[部署总入口](deploy/self-host/README.md)**

[下载 2.7.1 部署包](https://github.com/xingqimiao/Kira-HRT-Tracker/releases/download/self-host-v2.7.1/kira-hrt-self-host-2.7.1.tar.gz)。镜像 `kira-hrt-web` 与 `kira-hrt-api` 由 GitHub Packages 自动拉取；已有实例按维护文档的 `check-update` / `update` 或升级命令切到 2.7.1 即可。OCI/systemd 定制部署见 [旧部署手册](server/DEPLOY.md)。

---

## 安全与隐私

- **逐帐户加密**：每条记录由独立 DEK 加密，DEK 由口令 KEK 与部署主密钥分别包裹；失窃数据库转储在无密钥材料时不可读。
- **诚实边界**：本项目不承诺“服务端绝对零知识”——一旦启用 AI 助手（MCP），明文会进入模型提供商上下文。
- **无 SQL 级统计**：唯一公开聚合是 `/stats`（仅计数，无标识）；改密码会重写 DEK 包裹并终止全部令牌。

安全漏洞请按 **[`SECURITY.md`](SECURITY.md)** 私密报告。

## 上游与致谢

- 界面与思路分叉自 **[Oyama's HRT Tracker](https://github.com/xunxunProjects/Oyama-s-HRT-Tracker)**，在此致谢。
- 感谢 **[@LaoZhong-Mihari](https://github.com/LaoZhong-Mihari/HRT-Recorder-PKcomponent-Test)** 的药代动力学模型设计，以及 **[Transmtf Team](https://github.com/TransmtfTeam/Transmtf-HRT-Tracker)** 的算法扩展。
- 剂量与监测参考引用自 **[MtF.wiki](https://mtf.wiki/)**（CC BY-SA 4.0）与 **[Transfeminine Science](https://transfemscience.org/)**（仅引用结论与数值，未转载原文）。
- 完整第三方许可清单见 **[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md)**。

## 贡献者

感谢所有为本项目提交代码、文档与反馈的贡献者（上游项目的贡献者见上方「上游与致谢」）：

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

## 许可

本仓库以 **GPL-3.0 或更新版本** 发布（[`LICENSE`](LICENSE)），因备份读取器派生自 Featherline（GPL-3.0）；各上游原始声明保留在 [`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md)。药代动力学引擎为独立实现且参数取自公开文献，无非商业限制。
