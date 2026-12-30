# `drug` + `ester` 词表草稿（HRT Data Spec v0.1）

> 状态：**草稿**。来源是现有 `ester` 枚举（见 [对接指南 §2.5](hrt-import-export-protocol.zh-CN.md)）。

## 规则

- `drug`：**必填**，小写 kebab-case 的药物标识，取下面词表里的值。
- `ester`：**可选**，只在这是酯化形式时填，如 `valerate`。未酯化的药物省略该字段。
- `doseMG` 依旧是**药物本身的毫克数**（按药盒标注），不是当量。
- 读取方 MUST 同时兼容旧的单字段 `ester`（`"EV"` 等），按下表映射。
- 不认识的 `drug`：保留记录并原样存下，不参与建模，不要丢弃。
- 新增 `drug` / `ester` 取值通过规范仓库的 PR，不用 `x-` 前缀。

## 旧值 → 新值映射

| 旧 `ester` | `drug` | `ester` | 类别 | 参与建模（Kira） |
|---|---|---|---|---|
| `E2` | `estradiol` | — | 雌激素 | 是 |
| `EB` | `estradiol` | `benzoate` | 雌激素 | 是 |
| `EV` | `estradiol` | `valerate` | 雌激素 | 是 |
| `EC` | `estradiol` | `cypionate` | 雌激素 | 是 |
| `EN` | `estradiol` | `enanthate` | 雌激素 | 是 |
| `EU` | `estradiol` | `undecylate` | 雌激素 | 是 |
| `T` | `testosterone` | — | 雄激素 | 是 |
| `TC` | `testosterone` | `cypionate` | 雄激素 | 是 |
| `TE` | `testosterone` | `enanthate` | 雄激素 | 是 |
| `TU` | `testosterone` | `undecanoate` | 雄激素 | 是 |
| `CPA` | `cyproterone` | `acetate` | 抗雄 / 孕激素 | 否（仅可选 Transmtf 引擎） |
| `SPIRO` | `spironolactone` | — | 抗雄 | 否 |
| `BICAL` | `bicalutamide` | — | 抗雄 | 否（仅可选 Transmtf 引擎） |
| `P4` | `progesterone` | — | 孕激素 | 否 |
| `MPA` | `medroxyprogesterone` | `acetate` | 孕激素 | 否 |
| `NET` | `norethisterone` | — | 孕激素 | 否 |
| `RALOX` | `raloxifene` | — | SERM | 否 |
| `FIN` | `finasteride` | — | 5α 还原酶抑制剂 | 否 |
| `DUT` | `dutasteride` | — | 5α 还原酶抑制剂 | 否 |
| `GNRH` | `gnrh-analogue` | — | GnRH 类似物（未指定具体品种时的通用值） | 否 |

### 其他应用已出现的药物（建议一并收录）

| 常见缩写 / 来源 | `drug` | `ester` | 类别 |
|---|---|---|---|
| `LEUP`（Oyama） | `leuprorelin` | — | GnRH 激动剂（亮丙瑞林） |
| `TRIP`（Oyama） | `triptorelin` | — | GnRH 激动剂（曲普瑞林） |
| — | `goserelin` | — | GnRH 激动剂（戈舍瑞林） |
| `ANA`（Oyama） | `anastrozole` | — | 芳香化酶抑制剂 |
| `LET`（Oyama） | `letrozole` | — | 芳香化酶抑制剂 |
| `EXE`（Oyama） | `exemestane` | — | 芳香化酶抑制剂 |

## `route` 词表草稿（与 `drug` 并列）

| 规范 `route` | 含义 | 备注 / 跨应用对齐 |
|---|---|---|
| `oral` | 口服 | 通用 |
| `sublingual` | 舌下 | 通用 |
| `buccal` | 颊含 | 部分应用支持 |
| `gel` | 经皮凝胶 / 喷雾 | 通用 |
| `patchApply` | 贴片贴上 | 允许 `doseMG` 省略或为 `0`（配合 `releaseRateUGPerDay`） |
| `patchRemove` | 贴片撕下 | `doseMG` 为 `0` 或省略 |
| `injection` | 注射（未区分肌注/皮下） | 通用；兼容 Oyama 的 `sc` |
| `sc` | 皮下注射 | Oyama 独立路由；不支持的应用可归并为 `injection` |
| `nasal` | 鼻喷 | Oyama 支持；不支持的应用应跳过并报告或保留不建模 |
| `pellet` | 皮下埋植 | Oyama 支持；同上 |
| `rectal` | 直肠给药（栓剂） | 微粒化孕酮（P4）常见给药途径 |

「参与建模」是**应用自己的能力**，不属于规范。规范只管数据怎么表达。

## 导出方向（新 → 旧）

Kira 导出旧格式时反向查表。`(drug, ester)` 不在表里就**不写旧 `ester`**，并在导出报告里计数；不要硬凑成 `E2`（旧导入器会把不认识的值当成 `E2`，造成静默误读）。

## 待议

1. **`acetate` 算不算 ester**：CPA、MPA 的醋酸盐严格说也是酯，这里按酯处理，以便 `drug` 保持为母药。另一种做法是 `drug: "cyproterone-acetate"`，没有 `ester`。要选一种。
2. **`undecylate` 与 `undecanoate`**：雌二醇和睾酮的十一酸酯常见写法不同。这里照通行写法分开写，读取方可以把两者视为同一个 ester。
3. **`gnrh-analogue`** 是类别。是否要细分（leuprolide、triptorelin、goserelin 等）？
4. **缺失的药物**：如 dienogest、drospirenone、estriol、conjugated estrogens、oral vs 注射的睾酮凝胶等，需要向其他应用作者征集。
5. **`drug` 别名**：规范化表要不要同时收录常见别名（如 `E2`、`oestradiol`），供导入器做模糊匹配？
6. 每条记录的 `route` 与 `drug` 的合法组合（如 `estradiol` + `patchApply`），要不要写进规范。
