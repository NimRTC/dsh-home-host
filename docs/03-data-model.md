# 数据模型草案

平台层模型（成员注册表、会话、租户清单、上下文审计）见 [04-platform-architecture.md](04-platform-architecture.md)。本文只定义股票租户应用的数据。

存储原则：Markdown 日文件为唯一真源，索引与统计全部由脚本派生，不引入数据库。Git 版本链即审计链（按成员可选）。统计脚本只能读当前成员当前应用目录。

## 目录结构

数据根由 `--home` / `HOMEHOST_HOME` 指定，缺省项目下 `data/`，布局 `data/<member>/<app>/`（路径一律 `path.join` 拼接）：

```text
data/
  members.json                  # 平台成员注册表（OS 无关内部档案）
  sessions.json                 # 会话记录（令牌哈希 + 过期时间）
  audit/context-log.jsonl       # 上下文包审计流水
  <member>/
    stock/
      tenant.json               # 本租户清单（见下）
      ledger/
        2026-12-26.md           # 盘后预期（落盘后只追加回填区）
        2026-12-27.md
      reports/
        weekly-2026-W52.md
        monthly-2026-12.md
```

成员名与应用名强制小写 `[a-z0-9][a-z0-9-]{0,31}`，避免 Windows 大小写不敏感碰撞；所有路径规范化后校验，拒绝 `..` 穿越。

## 平台层表

| 实体 | 字段 | 说明 |
|---|---|---|
| Member | `name` | 成员名（小写标识） |
| | `pinHash` / `pinSalt` | scrypt 哈希与盐，永不存明文 PIN |
| | `createdAt` / `status` | 创建时间 / active、disabled |
| Session | `tokenHash` / `member` / `expiresAt` | 令牌哈希（不存明文）、所属成员、过期时间（默认 12h） |
| Tenant（`tenant.json`） | `app` / `schemaVersion` | 应用名（须与目录一致）/ 数据 schema 版本 |
| | `capabilities.dataSources` / `network` / `commands` | 数据源标识 / 网络目标类别 / 允许子命令白名单 |
| | `contextProviders` | 任务类型 → 允许下发的字段清单（如 `verify: [statement, invalidation, check]`） |
| ContextAudit（`context-log.jsonl`） | `at` / `member` / `app` / `task` / `fields` / `model` | 上下文包流水一行一条；密钥与未声明字段永不入包 |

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
- 所有派生统计只读当前成员的 `stock` 目录，不跨成员、不跨应用汇总。

## 口径要求

- 所有价格条件验证必须标注：数据源、复权口径（前/后/不复权）、报价时点（收盘）；
- 跨市场条目（若有）按当地交易日验证，不与 A 股交易日混排；
- 取数失败记 `未验证 + 原因`，不得以估算价回填。
