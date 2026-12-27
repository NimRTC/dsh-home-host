# dsh-home-host

[![CI](https://github.com/NimRTC/dsh-home-host/actions/workflows/ci.yml/badge.svg)](https://github.com/NimRTC/dsh-home-host/actions/workflows/ci.yml)

DeepSeek Harness (DSH) 家庭 AI 主机：数据落盘在家、远程大模型只处理本次任务上下文、应用按「成员 × 应用」双层租户隔离。首个租户应用为股票复盘账本：盘后写下可证伪的预期，次日回填是否命中，按把握分做校准统计，让复盘可验证、成体系。

> 原项目名 `dsh-stock-fupan`，2026 年改为中性平台名 `dsh-home-host`；股票复盘入口为 `homehost stock record|verify|report`。

> 不荐股、不预测涨跌、不给买卖点、不代下单。本项目是个人复盘记录与统计工具，不构成任何投资建议。

## 平台

家庭主机运行形态为 **DSH 插件薄壳 + 本地 `homehost` CLI 核心**（无独立常驻服务）：

- 插件薄壳负责对话追问、草稿确认与编排，永不替用户写预期结论；
- CLI 核心负责成员会话、租户策略校验、上下文包构建、落盘、取数回填与统计；
- 远程大模型只接收 CLI 按任务构建的最小上下文包，不直连文件系统、不跨租户检索；
- 成员身份是与操作系统无关的内部档案（本地 PIN/会话），兼容 Windows 与未来 Linux。

完整设计（双层租户、成员身份、上下文最小化、能力白名单、跨平台规则、应用接入契约）见 [平台架构](docs/04-platform-architecture.md)。股票账本是首个租户应用，其数据位于 `data/<member>/stock/`。

## 快速开始

要求 Node.js ≥ 18（CI 与开发环境用 24.x），无外部服务依赖。

```bash
git clone git@github.com:NimRTC/dsh-home-host.git
cd dsh-home-host
npm install

# 1) 建成员（内部档案，PIN 只存哈希）并登录一次
node bin/homehost.js member add alice --pin 1234
node bin/homehost.js member login alice --pin 1234      # 12 小时本机会话，写入 ./data/.session.json

# 2) 初始化股票应用（按 tenant.json 清单校验能力白名单）
node bin/homehost.js app init stock

# 3) 盘后记录一条可证伪预期（五要素缺一不可，一天最多 5 条）
node bin/homehost.js stock record \
  --target 600036 --confidence 3 --verify-at 2026-12-26 \
  --setup 趋势跟随 \
  --expectation "若明日收盘站上 MA5 则延续" \
  --invalidation "收盘跌破 MA5"

# 3b) 交易计划：多写三行——动作（做什么）+ 选票理由（为什么是这只）+ 持仓性质（跌了怎么办）
node bin/homehost.js stock record \
  --target "西安奕材（688783）" --confidence 3 --verify-at 2026-12-30 \
  --action 加仓 --why "跟踪过的票，跌破 15 认为安全边际够" --hold 长线 \
  --expectation "若明日不破 13.60 则逐步回到 15 上方" \
  --invalidation "收盘跌破 13.00 或连续两日缩量新低"

# 4) 次日生成回填草稿（只给客观数据与候选），人工确认后落盘
node bin/homehost.js stock verify --date 2026-12-25
node bin/homehost.js stock verify --date 2026-12-25 \
  --confirm --id EXP-2026-12-25-01 --result 命中 --attribution 个股事件

# 5) 生成自然周周报 / 自然月月报（默认只打印；加 --save 落盘到 <member>/stock/reports/）
node bin/homehost.js stock report --date 2026-12-25 --save
node bin/homehost.js stock month  --date 2026-12-25 --save

# 6) 导入外部清单（JSON 数组 / CSV / 从截图整理的行；默认干跑，不写台账）
node bin/homehost.js stock import --from D:\plan\list.json
node bin/homehost.js stock import --from D:\plan\list.json --resolve D:\plan\resolve.json
node bin/homehost.js stock import --from D:\plan\list.json --resolve D:\plan\resolve.json --confirm

# 7) 工作日盘后提醒（只判断该做什么，不生成预期）
node bin/homehost.js stock remind            # 今天要不要复盘、哪几条到期/逾期
node bin/homehost.js stock remind --log      # 定时任务用：真提醒时留一行审计
# 提醒里同时报持仓要处理的事：已跌破止损 / 已满时限（或剩 1 日）/ R4 已吐出全部浮盈；声明等解套的只报位置

# 7b) 当天复盘：登记实际成交 → 对照计划（计划内执行 / 计划内未执行 / 临时单 / 不动观察 / 日内T）
node bin/homehost.js stock fills --from D:\plan\fills-2026-12-25.csv            # 干跑：丢 0 价行、判重、逐行预览
node bin/homehost.js stock fills --from D:\plan\fills-2026-12-25.csv --confirm  # 落盘到 <member>/stock/fills/
node bin/homehost.js stock review --date 2026-12-25                            # 只打印
node bin/homehost.js stock review --date 2026-12-25 --save                     # 写 reviews/2026-12-25.md

# 8) 环境自检（装完先跑一次；出问题先跑它，再怀疑功能）
node bin/homehost.js doctor                  # node/数据根/身份/账本/时区/日历/提醒 七项
node bin/homehost.js doctor --json           # 同上，给模型或脚本读

# 9) 端到端自检：临时数据根里把 9 条命令各跑一遍 + 8 项交叉核对（改完代码先跑它）
node scripts/selfcheck-stock.js               # 25 步 + 8 项核对，失败会打印那一步的真实输出

# 9b) 定时提醒靠本机会话：默认 12 小时会第二天就静默失效，用长会话登录（上限 30 天）
node bin/homehost.js member login runshine --pin <pin> --ttl-hours 720
node bin/homehost.js doctor                   # identity 一行写会话剩多少小时，不足 48 小时告警
node scripts/selfcheck-stock.js --offline     # 不联网版

# 10) L2 旁路取证（只读本机 PostgreSQL 里的 L2 落库；不进 dataSources 白名单）
node scripts/l2-evidence.js --symbol 600487 --date 2026-12-21
node scripts/l2-evidence.js --symbol 600487 --date 2026-12-21 --at 13:52:40@38.81 --at 14:48:00@38.68 --window 3

# 11) 逐笔成交审计：一段时间里每笔成交对到当时的逐笔，判顺/逆/持平并汇总
node scripts/l2-fills-audit.js --home D:\dsh-data --member runshine --from 2026-12-21 --to 2026-12-25

# 12) 时点纪律：这个时点该不该动手（C1 追高 / C2 接跌 / C3 急跌砸只观察），单点或整段
node scripts/l2-timing-check.js --symbol 600487 --date 2026-12-21 --at 13:52:40 --side buy --px 38.81
node scripts/l2-timing-check.js --home D:\dsh-data --member runshine --from 2026-12-21 --to 2026-12-25
```

L2 取证为什么要旁路、覆盖哪些票、只读怎么保证，见 `docs/06-trade-review.md` 第 5b 节；时点三条约束的口径、阈值与上周复核结果见第 5c 节。连接参数走 `L2PG_*` 环境变量或 `<HOMEHOST_HOME>/_secrets/l2pg.json`（仓库里没有任何库口令）。

导入为什么默认干跑：外部清单里通常**没有把握分**，给过来的剧本也常是「明日剧本」而不是「若…则…」条件句。缺项会进 `blocked` 并逐条说明缺什么，人工把条件句与把握分写进 resolve 文件后才允许落盘；导入的条目会多一行来源标记（`- 来源:`，带稳定 id 的再补 `- 来源ID:` 用于判重），预期区一样落盘即冻结，当日上限仍是 5 条（超限整批拒绝，不写半批）。

> **关于 `dsh-stock-panel`**（2026-12-26 调整）：这条导入链路最初是为它写的，`ReviewSnapshot` 也仍然能导（`day` / `expectations[]` 那套）。但它已**降级为兼容格式**，不再是「明日计划」的主入口——面板侧是人工手写、实际使用频率低，没有形成长期验证。新东西不要围着它的字段设计；「明日计划」的正式入口（按规则由程序生成剧本）还没做。

同一天把同一份清单再导一次不会重复记账：CLI 按「来源 `来源ID`」或「标的 6 位代码 + 预期原文」指纹判重，已在账本里的进 `skipped` 不落盘；全部重复时返回 `imported: []` 和「幂等重跑」提示。判重在**干跑就输出**，不用等 `--confirm` 才知道。重复条目会直接灌水命中率的分母，所以这件事必须在导入端挡住，而不是事后靠人工删。

盘后提醒由 CLI 判断，不由定时器判断——定时器只负责到点跑一条命令：

```powershell
pwsh -File scripts\reminder-windows.ps1 -Member alice -DryRun   # 先看会注册什么（含要写进任务的 node 路径）
pwsh -File scripts\reminder-windows.ps1 -Member alice           # 周一至周五 15:10
```

Linux（含将来从 Windows 迁过去）用同一份口径的 crontab 安装器，别手写 `crontab -e`：

```bash
./scripts/reminder-linux.sh --member alice --dry-run   # 先看会写哪一行（含 node 路径与时区）
./scripts/reminder-linux.sh --member alice             # 幂等写入：重复执行只有一行
./scripts/reminder-linux.sh --member alice --uninstall # 只删自己那行，别人的 crontab 不动
```

两个安装器做的是同一件事，坑也各自踩过了：Windows 拒绝注册临时/沙箱目录里的 `node.exe`，Linux 同样拒绝 `/tmp`、`/run` 下的 node；Linux 还会先看系统时区——cron 按系统时区解释时刻，机器跑在 UTC 上 15:10 就成了北京时间 23:10，所以非 `+0800` 直接拒绝，要用 `--allow-foreign-tz` 显式放行。

非交易日会安静退出（但有欠账仍会说出来），没到收盘不发。

这两类坑（node 在临时目录、时区不是 +08:00）和「账本读成了另一本」是同一类问题：装的时候都安静，用起来才发现没数据。所以装完先跑一次自检，出问题也先跑它：

```bash
node bin/homehost.js doctor          # 七项：node / 数据根 / 身份 / 账本 / 时区 / 日历 / 提醒
node bin/homehost.js doctor --json   # 给模型或脚本读；有 fail 项时退出码 1
```

它不只报"通没通"，还会去读计划任务/crontab 里登记的那条命令行，**比对 `--home` 与当前数据根是否同一本账**、node 是不是临时目录里的——「提醒注册了但从来没响过」多半就是这里对不上。doctor 不需要登录，所以登不上时也能跑。

`--setup` 是可选的打法标签，五类固定：`趋势跟随` / `事件驱动` / `超跌反弹` / `板块轮动` / `逆势防守`；不写记「未标注」。它只用于月报分组，写非法值会被拒绝（防止自由文本把统计切碎）。

老成员目录升级到新命令时不会自动放权，要显式加白：

```bash
node bin/homehost.js app upgrade stock            # 干跑，只打印待新增项
node bin/homehost.js app upgrade stock --confirm  # 落盘；只加不减，撤权需手工改 tenant.json
```

升级只放「命令 + 上下文字段」：数据源与网络白名单是安全边界，`app upgrade` **不会**替你从 `tencent` 扩到 `eastmoney` / `akshare`——差异会以 `notGranted` 报出来，确需放开请手工改 `tenant.json` 并留 diff。

**身份规则（重要）**：命令以「当前登录成员」身份执行。`--member <name>` 不是凭据——单独写会被拒绝，它要么用于核对当前会话，要么配合 `--pin` 现场认证（`stock record --member alice --pin 1234 …`）。跨成员必须重新 `member login`，这样薄壳或模型没办法拼个成员名就去读别人的账本。

成员名（也就是 `<数据根>/<name>/` 这个目录名）**只允许小写字母、数字和短横线**——Windows 和 macOS 的文件系统不区分大小写，放行大写会让「同一成员两个目录」这种事发生。所以 `Runshine` 用的是 `runshine`。

改 PIN 用 `member passwd`，旧 PIN 本身就是凭据（不用先登录），改完该成员**所有会话立刻失效**——令牌只代表「当时过了 PIN」，换密通常意味着怀疑泄露，旧令牌继续有效等于没改：

```bash
node bin/homehost.js member passwd runshine --old <旧PIN> --new <新PIN>
```

数据根目录默认 `./data`，可用 `--home <dir>` 或 `HOMEHOST_HOME` 指定；`HOMEHOST_OFFLINE=1` 让所有取数显式失败而不是偷偷联网。

**真用起来请把数据根指到仓库外**（如 `D:\dsh-data`）：账本不该和代码同生共死——重新 clone、切分支、清理工作区都会顺手带走 `./data`。计划任务注册时传的 `-DataHome` 要和这里一致。

### 装进 DSH（插件薄壳）

CLI 是核心，DSH 侧只装一层薄壳（注册 `homehost_stock` 工具，不写文件）：

```bash
npm pack --pack-destination ./dist                       # 出 tarball（file: 目录不会装依赖）
dsh plugin --profile headless add -w 'file:<abs>/dist/dsh-home-host-0.0.0.tgz'
```

**装完还要给 dsh 进程设 `HOMEHOST_HOME`**（指向上面那个仓库外数据根，如 `D:\dsh-data`），再重启 dsh web。
薄壳是以插件安装目录为 cwd 起 CLI 的，不设就会回落到 `node_modules/dsh-home-host/data`——读不到登录会话（报 `--member alone is not a credential`），
而且重装插件账本即丢。插件已对这种情况**拒跑**并给出这句提示，不会假装成功。

激活与踩坑记录见 [DSH 薄壳契约](docs/05-dsh-shell.md)。

### 先看示例

不用先记账也能看到成品长什么样：

- 虚构标的的示例台账：`data/examples/demo/stock/ledger/2026-12-21.md` ~ `2026-12-24.md`（8 条预期，覆盖命中/部分命中/未命中/未回填四种状态，五类归因与五类 setup 标签都用到了）
- 由上面台账真实生成的脱敏示例周报：[`data/examples/demo/stock/reports/2026-12-21.md`](data/examples/demo/stock/reports/2026-12-21.md)（含概览、把握分校准、归因分布、逾期缺口、执行质量（示例没登记成交，所以这一节明写「无法评估」而不是填 0）、人工栏位留空）
- 同一份台账生成的示例月报：[`data/examples/demo/stock/reports/month-2026-12.md`](data/examples/demo/stock/reports/month-2026-12.md)（多一张按 setup 类型的命中率与样本量表，样本不足会自己标出来）
- 示例是**测试对象**而不是摆设：`test/examples.test.js` 会把它们拷进临时目录，走真实的 report/month 路径校验统计口径，断言示例标的必须是 `DEMO-*`，并要求仓库里的示例月报与代码当前输出**逐字节一致**（统计口径改了却没重新生成，CI 会红）。

## 定位

现有 DSH 股票生态已经拥挤：实时行情/盯盘面板、基本面研究工具箱、选股与回测各有头部（百星级）。本项目不重复造行情台，而是补一块空白——**跨日验证账本**：解决「我写的预期准不准、错在哪类、哪种把握的判断更可信」。

- **执行台**（如 `dsh-stock-panel`）解决日内节奏：盘后七步 → 竞价对照 → 盘中三问 → 尾盘定仓。
- **基本面工具箱**（如 `stock-analysis-plugin`）解决「为什么跟踪这家公司」：财报验证点与跟踪条件。
- **本项目**解决判断质量的时间序列：预期留痕、次日回填、错误归因、月度校准。

## 核心记录字段

每条预期必须包含：

1. **标的与方向**：股票/板块/ETF 及明确方向表述；
2. **可证伪表述**：禁止「看好」式模糊表述，必须写成条件句（若放量站上 X 则延续；跌破 X 则失效）；
3. **失效条件**：事先写死，事后只能改归因标签、不能改预期原文；
4. **把握分 1–5**：用于按分桶统计命中率，检验校准度；
5. **验证时点**：次日 / 次周，写明要看什么数据；
6. **验证结果**：命中 / 部分命中 / 未命中，由次日公开行情数据回填草稿、人工确认；
7. **归因标签（五选一）**：环境误判 / 板块节奏错 / 个股事件 / 执行纪律 / 纯随机噪声；
8. **类型标签（可选的第六项）**：趋势跟随 / 事件驱动 / 超跌反弹 / 板块轮动 / 逆势防守，只用于月报分组。

## 当前状态

平台内核、账本 MVP、月报、面板导入与盘后提醒已实装并有测试覆盖（`npm test`，67 项；CI 跑 Ubuntu + Windows 双平台）：

| 能力 | 状态 | 落点 |
|---|---|---|
| 成员 × 应用双层租户、PIN 哈希、会话令牌 | 已实现 | `src/members.js`、`src/tenant.js` |
| 身份凭据：本机会话 12h / `--member` + `--pin` 现场认证；成员名单独不作凭据；PIN 连续错 5 次锁 5 分钟 | 已实现 | `src/members.js`、`test/members-auth.test.js` |
| 移除成员即撤权：会话吊销 + 数据归档到 `.removed/`，`--purge` 才真删 | 已实现 | `src/members.js` |
| 改 PIN：`member passwd`（旧 PIN 即凭据，不必先登录），改完该成员全部会话失效 | 已实现 | `src/members.js`、`test/members-auth.test.js` |
| 租户升级：`app upgrade` 只把 manifest 新增的命令/上下文字段加白，干跑可预览；数据源与网络白名单不自动扩，差异以 `notGranted` 报出 | 已实现 | `src/tenant.js`、`test/stock-month.test.js`、`test/cli-flow.test.js` |
| 能力白名单（数据源/网络/命令）与上下文包最小化 + 审计 | 已实现 | `src/policy.js`、`src/context.js` |
| Markdown 台账（五要素校验、拒绝无条件表述、每日 5 条、id 不可重写） | 已实现 | `src/apps/stock/ledger.js` |
| 次日回填（腾讯日 K 生成草稿，人工单选五类归因，只改三行） | 已实现 | `src/apps/stock/index.js`、`quotes.js` |
| 自然周周报（概览/把握分校准/归因分布/逾期缺口/执行质量/纪律自检） | 已实现 | `src/apps/stock/report.js` |
| 自然月月报（按 setup 类型统计命中率与样本量、把握分校准、逾期缺口） | 已实现 | `src/apps/stock/report.js`、`.dsh/skills/stock-monthly-report` |
| 外部清单导入（JSON / CSV / 截图识别 → 干跑 → resolve 补齐 → `--confirm`；`dsh-stock-panel` 的 `ReviewSnapshot` 已降级为兼容格式；条目带 `- 来源:` 行，同日重复导入按来源ID/内容指纹判重幂等，超 5 条整批拒绝） | 已实现 | `src/apps/stock/importer.js`、`.dsh/skills/stock-import` |
| 交易计划两行：`- 动作:`（买入/加仓/减仓/清仓/不动/观察）、`- 选票理由:`（一句话，≤120 字）与可选的 `- 持仓性质:`（短线/长线/底仓做T，决定跌了怎么办）；老条目不受影响 | 已实现 | `src/apps/stock/ledger.js`、`src/apps/stock/taxonomy.js`、`test/stock-review.test.js`、`test/stock-execution.test.js` |
| 成交登记 `stock fills`（CSV/JSON/截图行 → 干跑 → `--confirm`；0 价 0 量重复行丢弃、同向判重幂等、一行不合规整批拒绝） | 已实现 | `src/apps/stock/fills.js`、`test/stock-fills.test.js` |
| 当日复盘 `stock review`（计划 vs 成交五分类：计划内执行 / 计划内未执行 / 临时单 / 不动观察 / 日内T；胜负按 **T+1 收盘**，临时单另看 3 日，日内 T 当天按卖价 vs 买价结算；`- 持仓性质: 短线` 且 T+1 ≤ -4% 只提示不替你决定；取不到价写 pending 不估算） | 已实现 | `src/apps/stock/review.js`、`test/stock-review.test.js`、`test/stock-execution.test.js` |
| 持仓性质登记（`stock position`：`positions.json`，跟着这一仓走，不写计划也算得出止损线） | 已实现 | `src/apps/stock/positions.js` |
| 持仓快照（eview 第 4 节：本仓买入均价、短线止损线 = 均价 × 96%、最新收盘距止损、持有第几个交易日、第 10 日到期提示；没成交的日子也输出，止损与时限每天可看） | 已实现 | src/apps/stock/review.js、src/apps/stock/fills.js（eadAllFills） |
| 周报第 5 节「执行质量（计划 vs 实际成交）」：逐日分类、临时单占比、计划单 vs 临时单 T+1 胜率、做 T 降/抬成本次数、本周临时单逐笔清单 | 已实现 | `src/apps/stock/report.js` |
| DSH 薄壳（`homehost_stock` 工具注册、bundle 装进 profile 并激活） | 已实现 | `plugin.mjs`、`cordis.patch.yml` |
| 环境自检（`doctor`：node/数据根/身份/账本/时区/日历/提醒七项；读回定时器命令行比对数据根与 node 路径；不需要登录） | 已实现 | `src/doctor.js`、`test/doctor.test.js`、`plugin.mjs` 的 `homehost_doctor` |
| 真实模型会话里由模型调用工具、连续 5 个交易日 dogfood | 待本人使用验证 | 见路线图阶段 0 出口条件 |
| 工作日盘后提醒（交易日/已记/到期/逾期由 CLI 判断，`scripts/reminder-windows.ps1` / `scripts/reminder-linux.sh` 只负责到点触发；不生成预期） | 已实现 | `src/apps/stock/remind.js`、`.dsh/skills/stock-reminder` |
| Web 视图 | 未开始 | [路线图](docs/02-roadmap.md) 阶段 3 |

## 明确不做（红线）

- 不做行情面板 / K 线 / 实时盯盘（生态已有头部，重做必同质化）
- 不做选股、回测、估值模型（工具箱已占）
- 不荐股、不预测涨跌、不给买卖点、不展示「胜率」承诺
- 不接真实交易接口、不自动下单
- 不内置行情数据分发；数据源由用户自行配置合法公开源，插件只做验证回填
- AI 只负责追问字段齐全性与起草回填，**永不替用户写预期结论**，草稿必须人工确认

## 数据口径

- 验证只用收盘后公开行情：当前实现取腾讯 `fqkline` 日 K，个股前复权（qfq），指数不复权；主入口 `web.ifzq.gtimg.cn` 被 WAF 拦截（HTTP 501）时自动退到同源的 `proxy.finance.qq.com`，两条都是腾讯，`dataSources` 口径不变。
- 交易日历不本地维护节假日表，直接用 `sh000001` 指数实际返回的 bar；接口挂了就标「无法判定逾期」，不做推定。
- 取数失败一律标「未验证」并给原因，不脑补、不兜底造数。
- 台账原文（预期）一旦落盘不允许改写，只能追加回填；Git diff 即审计链。

## 去留标准（6–8 周）

1. 连续 20 个交易日是否仍在主动写账（断档超 1 周 → 先修体验，不推开源）；
2. 把握分分桶命中率是否有区分度（5 分与 2 分无差异 → 改预期范式，不加功能）。

两项通过再投入 Web 视图与执行台导入；不通过冻结为个人脚本。

## 文档

- [MVP 规格说明](docs/01-mvp-spec.md)
- [路线图](docs/02-roadmap.md)
- [数据模型草案](docs/03-data-model.md)
- [平台架构](docs/04-platform-architecture.md)（双层租户、成员身份、上下文最小化、能力白名单、跨平台规则）
- [DSH 薄壳契约](docs/05-dsh-shell.md)（bundle 安装、工具注册、踩坑记录）
- 示例：[虚构台账](data/examples/demo/stock/ledger/2026-12-21.md) 与 [脱敏示例周报](data/examples/demo/stock/reports/2026-12-21.md)

## License

MIT（以仓库 LICENSE 为准）
