---
name: stock-import
description: 从 dsh-stock-panel 单向导入次日预期清单。用户说「把面板的清单导进来」「今天的预期导一下」「面板导出的 CSV / 截图」时使用；调用 homehost stock import 干跑、补齐、再 --confirm 落盘。
---

# 导入面板次日预期清单（单向）

## 边界（硬约束）

- **方向只有一个**：面板 → 本账本。绝不回写面板、不改面板文件。
- **落盘只走 CLI**。你可以读文件、读截图、生成 resolve 文件，但台账只能由 `homehost stock import --confirm` 产出。
- **面板没有把握分**。缺口就是缺口：让用户给，或留 blocked。**不替用户编 1–5 的数字。**
- **类型不从面板标签反推**。`tags.role`（leader/follower/catchup）、`state`（strong/divergence…）
  是面板自己的语义，不等于我们的五类打法；导入默认记「未标注」，除非用户明确指定。
- 面板的 `scenario` 是「明日剧本」，不是「若…则…」。**不满足条件句的条目一律 blocked**，
  要改写成条件句得由用户点头。

## 对方实际给的形态（先认清，别自己猜）

`dsh-stock-panel`（LisonEvf/dsh-stock-panel）的「次日预期清单」落在浏览器 localStorage
`dsh-stock-panel:review:v2`，新版回落到 DSH 存储域 `stock-panel`，形状是 `ReviewSnapshot`：

```json
{ "day": "2026-12-24", "savedAt": "…",
  "expectations": [ { "id": "e1", "symbol": "SH603138", "name": "海量数据",
    "tags": { "themeDay": "day2+", "level": "high", "role": "leader" }, "state": "strong",
    "scenario": "…", "auctionOK": "…", "failIf": "…", "reason": "…" } ] }
```

它是 **JSON，不是 CSV**；面板本身没有「导出按钮」，所以用户说的「CSV / 截图」通常是
他自己复制或截的。三种来源都能导，但都走同一道校验闸门：

| 来源 | 怎么喂进 CLI |
| --- | --- |
| ReviewSnapshot JSON | `--from snapshot.json`（`day` 即默认记录日） |
| 复制出来的 CSV | `--from list.csv`，列见下 |
| 截图 | 你读图 → 逐行写进 resolve 文件 → `--from` 一个只含 `#序号` 的最小 JSON，或直接用 CSV |

CSV 认这几列（中英均可，缺列会被校验层拦）：`标的/预期/失效条件/把握分/类型/验证时点/备注`。

## 字段映射（写死部分）

| 面板字段 | 我们这里 |
| --- | --- |
| `symbol` + `name` | `标的` → `名称（6位代码）` |
| `scenario` | `预期`（不满足条件句就 blocked） |
| `failIf` | `失效条件` |
| `reason` / `auctionOK` / `tags` / `state` | 拼进备注，不改判定口径 |
| `confidence` | **面板没有** → 必须由人给 |
| `tags.role` / `state` | **不映射**到类型 |
| 无 | 验证时点缺省 = 记录日次日收盘（面板条目是明日剧本），干跑里逐条可见 |

## 步骤

1. **确认身份**：`homehost member whoami`。报 `no current member` 就让用户自己 `member login`。
2. **干跑**（默认就是干跑，不写盘）：

   ```
   homehost stock import --from D:\path\snapshot.json
   ```

   看输出里的 `rows` 与 `blocked`：每条 blocked 的 `reason` 会直说缺什么。
3. **补齐人工判断**：把用户给的条件句、把握分、类型写进 resolve 文件（键是面板条目 `id` 或 `#序号`）：

   ```json
   { "e1": { "expectation": "若开盘高开3%以上且不破均价，则看封板", "confidence": 4, "setup": "事件驱动" } }
   ```

   ```
   homehost stock import --from D:\path\snapshot.json --resolve D:\path\resolve.json
   ```

   仍缺的条目继续留在 blocked——**不要为了能导进去而降低校验**。
4. **落盘**（这一步会写台账，必须用户明确同意）：

   ```
   homehost stock import --from D:\path\snapshot.json --resolve D:\path\resolve.json --confirm
   ```

   导入的条目会比手工录入多一行 `- 来源: dsh-stock-panel`（面板式 id 再补一行 `- 来源ID:`，
   只用来判重）；预期区一样落盘即冻结。
5. 回报时要讲清：导了几条（`imported`）、跳了几条（`skipped` 及其 `reason`）、跳的原因、落在哪一天。

## 失败处理

- `导入会超当日上限`：CLI 整批拒绝（不会写半批）。让用户取舍，不要拆成两次偷偷塞。
- `capability denied: commands "import"`：旧版 tenant.json，走 `homehost app upgrade stock` 干跑 →
  用户确认后 `--confirm`。
- 同一份清单重复导入：CLI 自己判重（面板 `来源ID`，或「标的 6 位代码 + 预期原文」指纹），
  已记过的进 `skipped` 不重复落盘；全部重复时返回 `imported: []` 加「幂等重跑」提示，这是正常结果，
  不要当成失败重试，也不要为了「看起来导进去了」去改台账。
- 用户说「这两条是同一个预期、删一条」：不要去改已落盘的预期区。告诉用户预期区落盘即冻结，
  要改只能人工编辑台账文件，并在备注里说明改了什么。
- 截图字迹看不清的字段：留空进 blocked，不要把模糊字符猜成代码或数字。

## 不要做

- 不要读别的成员的台账，也不要把导入结果写到别的成员目录。
- 不要把「面板说看好」直接写成我们的预期；条件句与把握分都是用户的判断。
- 不要根据导入结果给买卖建议。
