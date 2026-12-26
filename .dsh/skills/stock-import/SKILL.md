---
name: stock-import
description: 把用户手上现成的清单（JSON / CSV / 截图整理）单向导入本账本。用户说「把这份清单导进来」「今天的预期导一下」「我这几条想法录进去」时使用；调用 homehost stock import 干跑、补齐、再 --confirm 落盘。旧版 dsh-stock-panel 的 ReviewSnapshot 只是兼容格式之一，不是主入口。
---

# 导入外部清单（单向）

## 定位（2026-12-26 调整）

原来这条链路是给 `dsh-stock-panel` 写的。用户自己评估：那边的「操作面板」他平时用得很少，
**没有形成长期验证**，因此不再把它当成「明日计划」的主入口。

现在的口径：

- **导入是通用能力**：用户给什么格式的文件，就导什么（JSON 数组、CSV、或他念/你从截图读出来的行）
- `ReviewSnapshot` 保留为**兼容格式之一**（`day` / `expectations[]` 那套），历史文件仍能导，
  但**不再围绕它设计新东西**，也不要主动建议用户去面板里导出
- 「明日计划」的下一个入口（按规则程序生成）**还没做**：现在仍由用户给文字或表格

## 边界（硬约束）

- **方向只有一个**：外部文件 → 本账本。绝不回写来源、不改用户的原始文件。
- **落盘只走 CLI**。你可以读文件、读截图、生成 resolve 文件，但台账只能由 `homehost stock import --confirm` 产出。
- **把握分只由人给**。缺就留 `blocked`，**不替用户编 1–5 的数字**。
- **类型不从外部标签反推**。面板的 `tags.role`（leader/follower/catchup）、`state`（strong/divergence…）
  是它自己的语义，不等于我们的五类打法；默认记「未标注」，除非用户明确指定。
- **外部给的剧本不是条件句**（如面板的 `scenario` 是「明日剧本」）。**不满足条件句的一律 blocked**，
  改写成「若…则…」得由用户点头。

## 能喂进来的三种形态

| 来源 | 怎么喂进 CLI |
| --- | --- |
| JSON 数组，或 `{ "expectations": [...] }`（含旧版 ReviewSnapshot） | `--from list.json`（快照式带 `day` 时，`day` 即默认记录日） |
| CSV / 从表格复制出来的文本 | `--from list.csv`，列见下 |
| 截图 | 你读图 → 逐行写成 CSV 或带 `#序号` 的最小 JSON → `--from <那个文件>`；模糊字符留空进 blocked |

CSV 认这几列（中英均可，缺列会被校验层拦）：`标的/预期/失效条件/把握分/类型/验证时点/备注`。

## 字段映射（写死部分）

| 外部字段 | 我们这里 |
| --- | --- |
| `symbol` + `name`（或 CSV 的标的列） | `标的` → `名称（6位代码）`；只给代码时按 6 位归一 |
| 剧本 / `scenario` / 预期列 | `预期`（不满足条件句就 blocked） |
| `failIf` / 失效条件列 | `失效条件` |
| `reason` / `auctionOK` / `tags` / `state` | 拼进备注，不改判定口径 |
| `confidence` | **外部一般不写** → 必须由人给 |
| `tags.role` / `state` | **不映射**到类型 |
| 无 | 验证时点缺省 = 记录日次日收盘（干跑里逐条可见） |

## 步骤

1. **确认身份**：`homehost member whoami`。报 `no current member` 就让用户自己 `member login`。
2. **干跑**（默认就是干跑，不写盘）：

   ```
   homehost stock import --from D:\path\list.json
   ```

   看输出里的 `rows` 与 `blocked`：每条 blocked 的 `reason` 会直说缺什么。
3. **补齐人工判断**：把用户给的条件句、把握分、类型写进 resolve 文件（键是来源 `id` 或 `#序号`）：

   ```json
   { "e1": { "expectation": "若开盘高开3%以上且不破均价，则看封板", "confidence": 4, "setup": "事件驱动" } }
   ```

   ```
   homehost stock import --from D:\path\list.json --resolve D:\path\resolve.json
   ```

   仍缺的条目继续留在 blocked——**不要为了能导进去而降低校验**。
4. **落盘**（这一步会写台账，必须用户明确同意）：

   ```
   homehost stock import --from D:\path\list.json --resolve D:\path\resolve.json --confirm
   ```

   导入的条目比手工录入多一行来源标记；来源带稳定 id 的再补一行 `- 来源ID:`（只用来判重）。
   预期区一样落盘即冻结。
5. 回报时要讲清：导了几条（`imported`）、跳了几条（`skipped` 及其 `reason`）、跳的原因、落在哪一天。

## 失败处理

- `导入会超当日上限`：CLI 整批拒绝（不会写半批）。让用户取舍，不要拆成两次偷偷塞。
- `capability denied: commands "import"`：旧版 tenant.json，走 `homehost app upgrade stock` 干跑 →
  用户确认后 `--confirm`。
- 同一份清单重复导入：CLI 自己判重（来源 `来源ID`，或「标的 6 位代码 + 预期原文」指纹），
  已记过的进 `skipped` 不重复落盘；全部重复时返回 `imported: []` 加「幂等重跑」提示，这是正常结果，
  不要当成失败重试，也不要为了「看起来导进去了」去改台账。
- 用户说「这两条是同一个预期、删一条」：不要去改已落盘的预期区。告诉用户预期区落盘即冻结，
  要改只能人工编辑台账文件，并在备注里说明改了什么。
- 截图字迹看不清的字段：留空进 blocked，不要把模糊字符猜成代码或数字。

## 不要做

- 不要读别的成员的台账，也不要把导入结果写到别的成员目录。
- 不要把「来源说看好」直接写成我们的预期；条件句与把握分都是用户的判断。
- 不要主动去翻浏览器 localStorage / 别的项目目录「抓」清单：只读用户明确给出的那个文件。
- 不要根据导入结果给买卖建议。
