# 数据模型草案

平台层模型（成员注册表、会话、租户清单、上下文审计）见 [04-platform-architecture.md](04-platform-architecture.md)。本文只定义股票租户应用的数据。

存储原则：Markdown 日文件为唯一真源，索引与统计全部由脚本派生，不引入数据库。Git 版本链即审计链（按成员可选）。统计脚本只能读当前成员当前应用目录。

## 目录结构

数据根由 `--home` / `HOMEHOST_HOME` 指定，缺省项目下 `data/`，布局 `data/<member>/<app>/`（路径一律 `path.join` 拼接）。

生产使用建议把数据根放在仓库之外（例：`D:\dsh-data`）：`./data` 会随重新 clone / 切换工作区消失，而账本是不可再生资产。计划任务里的 `-DataHome` 必须与之一致，否则定时器读的是另一份空账本。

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
| setup | enum | 否 | setup 类型（人工标签）：趋势跟随 / 事件驱动 / 超跌反弹 / 板块轮动 / 逆势防守；缺省「未标注」 |
| statement | string | 是 | 可证伪条件句（若…则…；若…则失效） |
| invalidation | string | 是 | 失效条件，价格/量能/同步度口径写明 |
| confidence | int 1–5 | 是 | 把握分，落盘锁定 |
| source | string | 否 | 来源标记：仅外部导入的条目写 `- 来源: dsh-stock-panel`；手工录入没有这一行 |
| source_id | string | 否 | 面板侧条目 id：导入条目写 `- 来源ID: <id>`，只用于判重（幂等），不参与统计 |
| verify_at | date | 是 | 验证时点（次日或次周收盘） |
| result | enum | 回填 | 命中 / 部分命中 / 未命中 / 未验证 |
| result_note | string | 回填 | 回填依据（触发的价格条件、同步家数、数据来源与口径） |
| attribution | enum | 回填 | 环境误判 / 板块节奏错 / 个股事件 / 执行纪律 / 纯随机噪声 |
| discipline_flags | list | 回填 | 计划外交易 / 未按失效处理 / 追高（可多选） |

`setup` 是**后加的可选字段**，落地方式是台账里多一行 `- 类型: <标签>`：

- 老条目没有这一行，统计时归入「未标注」，**不回填、不猜、不改写原文**；
- 标签是固定枚举，写非法值 CLI 直接拒绝（防止自由文本把统计切碎）；
- 加标签不改变「预期区落盘即冻结」规则——它属于预期区，落盘后同样不可改。

`source` 同理是可选行 `- 来源: <来源>`，只在导入时写：

- 写它是为了让读账本的人知道**这条预期不是本人手写**，而不是为了让统计更好看；
- 手工 `record` 的条目没有这一行，解析层读出 `null`；
- 导入不改任何判定口径：条件句、把握分、失效条件仍按 `record` 同一套校验，
  `dsh-stock-panel` 的 `tags.role` / `state` **不映射**成 `setup`（那是它自己的语义），
  导入条目默认记「未标注」，除非用户明确指定；
- 面板条目是「明日剧本」，没有验证时点，导入时缺省取 `记录日次日 收盘`，并在干跑输出里逐条可见。

`source_id` 是给机器用的，不是给人看的：`- 来源ID: e1`。

- 只有面板式 id 才写（`e1`、`exp-3` 这类）；CSV 没有稳定 id，映射出来的 `#1`/`#2` 是本文件里的
  位置，换个文件就变，**不写进台账**；
- 它唯一的用途是判重：同一天再导一次同一份清单，能认出「这条已经记过了」；
- 判重同时看两样：`来源 + 来源ID`，以及「标的（按 6 位代码归一） + 预期原文」指纹。第二条让
  手写条目和导入条目也能互相认出来，避免同一条预期在账本里出现两次、把命中率的分母灌水；
- 判重发生在**干跑阶段就会输出**（`skipped` 与逐条的 `duplicate`），不是等 `--confirm` 才拦。

## 状态机

```text
draft（对话中未落盘）
  → recorded（盘后落盘，预期区锁定）
  → verified（回填完成，锁定 result/attribution）
  → overdue（超过 verify_at 一个交易日未回填，周报单列）
  → verified（迟到回填后转入，备注迟到天数）
```

## 派生统计（周报/月报脚本计算，不回写原文）

- 命中率 = 命中 ÷（命中 + 部分命中 + 未命中）；「未验证」不进分母（取数失败不是判断错的证据）；
- 把握分校准：按 confidence 分桶的命中率与样本数；
- 按 setup 类型：各类型的条目数、可判定数、命中率与样本量（可判定 < 3 标「样本不足」，月报输出）；
- 归因分布：五类计数占比；
- 逾期缺口：状态为 overdue 且仍未回填的条目清单。
- 所有派生统计只读当前成员的 `stock` 目录，不跨成员、不跨应用汇总。

## 口径要求

- 所有价格条件验证必须标注：数据源、复权口径（前/后/不复权）、报价时点（收盘）；
- 跨市场条目（若有）按当地交易日验证，不与 A 股交易日混排；
- 取数失败记 `未验证 + 原因`，不得以估算价回填。
