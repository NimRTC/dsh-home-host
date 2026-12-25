# 数据模型草案

存储原则：Markdown 日文件为唯一真源，索引与统计全部由脚本派生，不引入数据库。Git 版本链即审计链。

## 目录结构

```text
ledger/
  2026-12-26.md      # 盘后预期（落盘后只追加回填区）
  2026-12-27.md
reports/
  weekly-2026-W52.md
  monthly-2026-12.md
```

## 预期条目（Expectation）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| id | string | 是 | `EXP-YYYY-MM-DD-NN`，当日序号 |
| symbol | string | 是 | 标的（板块/股票/ETF 代码+简称） |
| statement | string | 是 | 可证伪条件句（若…则…；若…则失效） |
| invalidation | string | 是 | 失效条件，价格/量能/同步度口径写明 |
| confidence | int 1–5 | 是 | 把握分，落盘锁定 |
| verify_at | date | 是 | 验证时点（次日或次周收盘） |
| result | enum | 回填 | 命中 / 部分命中 / 未命中 / 未验证 |
| result_note | string | 回填 | 回填依据（触发的价格条件、同步家数、数据来源与口径） |
| attribution | enum | 回填 | 环境误判 / 板块节奏错 / 个股事件 / 执行纪律 / 纯随机噪声 |
| discipline_flags | list | 回填 | 计划外交易 / 未按失效处理 / 追高（可多选） |

## 状态机

```text
draft（对话中未落盘）
  → recorded（盘后落盘，预期区锁定）
  → verified（回填完成，锁定 result/attribution）
  → overdue（超过 verify_at 一个交易日未回填，周报单列）
  → verified（迟到回填后转入，备注迟到天数）
```

## 派生统计（周报脚本计算，不回写原文）

- 命中率 = (命中 + 0.5×部分命中) / 已回填数；
- 把握分校准：按 confidence 分桶的命中率与样本数；
- 归因分布：五类计数占比；
- 逾期缺口：状态为 overdue 且超过一周仍未回填的条目清单。

## 口径要求

- 所有价格条件验证必须标注：数据源、复权口径（前/后/不复权）、报价时点（收盘）；
- 跨市场条目（若有）按当地交易日验证，不与 A 股交易日混排；
- 取数失败记 `未验证 + 原因`，不得以估算价回填。
