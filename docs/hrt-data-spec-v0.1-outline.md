# HRT Data Spec v0.1 — 大纲草稿

> 目标：把现有 [Kira 对接指南](hrt-import-export-protocol.zh-CN.md) 拆成「中立规范」+「Kira 实现指南」。
> 状态：**草稿**，用于和其他应用作者讨论。

## 复用 / 新写 对照

| 规范章节 | 内容 | 来源 |
|---|---|---|
| 1. 范围与术语 | 适用对象、MUST/SHOULD 用语、「记录/事件/化验」定义 | 新写 |
| 2. 文件封装 | `format` 标识、`version`、`meta.exportedAt`、可选加密 | 复用 §1、§2.8、§4.1 → `format` 改为中立值或允许多个 |
| 3. 时间 | **已定**：规范字段用 ISO 8601（UTC，如 `"time": "2026-01-01T00:00:00Z"`）；读取方 MUST 同时兼容旧的 `timeH`（1970 起的小时数），两者都有时以 ISO 为准。补时区与夏令时说明 | 复用 §2.1，补时区 |
| 4. 用药事件 `events[]` | `id`、`timeH`、`route`、`ester`、`doseMG`、`extras` | 复用 §2.2、§2.4–2.6、§4.3 |
| 5. 化验 `labResults[]` | `concValue`、`unit`、`analyte`、监测项 | 复用 §2.3、§2.3.1 |
| 6. 可选集合 | `doseTemplates`、`journal`、`quickDoses`、体重等 | 复用 §2.7 |
| 7. 合并语义 | 省略 = 不动，`[]` = 清空，`null` = 明确清空；同 ID 更新策略 | 复用 §4.2、§7 |
| 8. 错误处理 | 非法行：跳过并报告条数（SHOULD），不要静默 | 复用 §4.4，增强 |
| 9. 扩展与兼容 | 未知字段保留或忽略；自定义字段用 `x-` 前缀；枚举新增规则；版本升级规则 | **新写（重点）** |
| 10. 规范化词表 | 单位换算、药名别名（EV / 戊酸雌二醇…）、`drug`+`ester` 与 `route` 词表 | 复用 §2.5，补词表与别名 |
| 11. 一致性测试 | 一组标准 JSON + 预期导入结果，覆盖 edge case | **新写（重点）** |
| 12. 变更记录 | | 复用 §10 |

## 留在 Kira 指南里的内容

§0 各应用适配情况、§3 导出示例代码、§5 自测步骤、§6 AI 提示词、§8 FAQ、Kira 的 20000 条上限、Oyama 云备份等。

## 需要先和社区定的问题

1. ~~时间单位~~ **已定**：规范用 ISO 8601，读取方兼容 `timeH`。Kira 内部继续用 `timeH`，只在导入/导出边界转换（改动集中在 `src/hooks/useBackupImportExport.ts`、`src/hooks/useAppData.ts` 与 `src/utils/backup/`）；导出时 `time` 与 `timeH` 双写，过渡期后再议是否去掉 `timeH`。
2. ~~`format` 值~~ **已定**：通用协议用新的中立值（暂定 `hrt-data`，名称待最终确认）；Kira 继续同时接受 `kira-hrt` 与新值。
3. ~~`ester` 字段~~ **已定**：拆成 `drug`（药物，如 `estradiol` / `cyproterone`）+ `ester`（仅酯类药物填写，如 `valerate` / `acetate`）。需要定义 `drug` 词表，并给出从旧 `ester` 值（EV、CPA…）到 `drug`+`ester` 的映射表；读取方兼容旧 `ester` 单字段。
4. **`doseMG` 语义**：药物本身毫克数（已定）。贴片按日释放速率录入时允许 `doseMG` 省略或为 `0`（配合 `releaseRateUGPerDay`）；凝胶的 `doseMG` 为有效成分毫克数，浓度/面积/部位放 `extras`，自定义凝胶产品建议预留可选 `gelProducts[]` 目录字段。
5. **多模式（transfem / transmasc）**：放进核心规范，还是作为扩展？
6. ~~仓库与许可证~~ **已定**：独立仓库 `hrt-data-spec`，MIT。

## 需要收集的 edge case（向みかんミックス等人征集）

- 时区、夏令时、缺时间只有日期
- 单位混用与小数逗号
- 同一时刻重复记录、ID 冲突
- 周期性方案 vs 逐条记录
- 浮点噪声（如 `12.499934...`）
- 旧版导出缺字段
