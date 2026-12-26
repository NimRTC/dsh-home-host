# DSH 插件薄壳（对话层）契约

薄壳只做三件事：**触发、追问、确认**。它永不写文件、永不判定命中、永不替用户写预期结论。
落盘、校验、取数与统计全部在本地 `homehost` CLI 核心内完成（见 [04-platform-architecture.md](04-platform-architecture.md)）。

## 目录约定

```
.dsh/skills/
├── stock-record/SKILL.md          盘后写预期
├── stock-verify/SKILL.md          次日回填
├── stock-weekly-report/SKILL.md   自然周周报
├── stock-monthly-report/SKILL.md  自然月月报
├── stock-import/SKILL.md          面板清单导入（单向）
└── stock-reminder/SKILL.md        工作日盘后提醒
```

- `SKILL.md` 以 YAML frontmatter 开头，至少含 `name`（kebab-case，须与目录名一致）与 `description`。
- 项目根是含 `.git` 的最近祖先目录；`<项目根>/.dsh/skills` 属于优先级最高的一档 skill 扫描目录
  （同级还有 `.agents/skills`、用户级 skill 目录等）。名称冲突时优先级高者生效。
- 上述目录位置与 rank 来自 DSH 的公开文档（截至 2026-12-25），本机未安装 DSH，
  **尚未在本机实测**。安装后应先用一次真实对话验证触发是否命中。

## 触发词与命令映射

| Skill | 触发示例 | 调用的 CLI |
|---|---|---|
| `stock-record` | 写复盘 / 记一条预期 / 今天的判断记一下 | `homehost stock record [--member <m>] --draft '<json>'` |
| `stock-verify` | 回填 / 昨天那条怎么样 / 这条算命中吗 | `homehost stock verify [--member <m>] --date <d>` → 人确认后 `--confirm --id … --result … --attribution …` |
| `stock-weekly-report` | 周报 / 这周复盘情况 / 把握分有没有用 | `homehost stock report [--member <m>] [--date <d>] [--save]` |
| `stock-reminder` | 今天要复盘吗 / 盘后提醒 / 该回填什么 | `homehost stock remind [--date <d>] [--log]` |
| `stock-import` | 导入面板清单 / 把 panel 的预期导进来 | `homehost stock import --from <json\|csv> [--resolve <json>] [--confirm]`（默认干跑） |
| `stock-monthly-report` | 月报 / 哪种类型胜率高 / 按打法统计一下 | `homehost stock month [--member <m>] [--date <d>] [--save]`（旧租户先 `homehost app upgrade stock --confirm`） |

**身份归属**：命令以本机当前登录成员执行（`member login` 写的 12 小时会话）。
`--member` 只是断言「我以为是这个成员」，CLI 会拿它跟会话比对，不一致直接拒绝；
它不是凭据，薄壳也不能用它切成员。会话过期时 CLI 报 `no current member`，
此时应请用户本人在终端 `homehost member login <name> --pin <pin>`，PIN 不进对话。

## 三条不可协商的分工

1. **落盘只走 CLI**。Skill 里没有任何「写 `ledger/*.md`」的指令，只有命令调用。
2. **模型只看上下文包**。`verify` 下发的只有 `statement / invalidation / check` 三个字段
   （由 `tenant.json` 的 `contextProviders.verify` 声明并经 `context.js` 过滤），不含把握分与整本台账。
3. **判定与归因由人单选**。`--confirm` 只能由用户在对话里明确选定后执行；候选仅是参考。

## 失败即真相

CLI 的报错文案是给用户看的：薄壳应原样回述并按提示补问，不得篡改用户原始表述来「跑通」。
取数失败一律呈现为「取不到」，禁止用记忆价、估算价或猜测值填充。

## bundle：已实装，`homehost_stock` 工具已注册

真正的「插件包」形态是一个 npm 包，在 `package.json` 里声明
`"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，由
`dsh plugin --profile <name> add <包名>` 装进 profile 的 `node_modules` 并对账进 bundles 列表。

本仓库已按此形态提交：`cordis.patch.yml` 用行式 `insert` 挂一行 `id: homehost`、
`name: 'dsh-home-host/plugin.mjs'`；`plugin.mjs` 导出 `{ name, inject, apply }`。

注册了两个工具：`homehost_stock`（记账主链路）和 `homehost_doctor`（环境自检）。后者单独成工具而不是加个
`command` 枚举，是因为它必须能在"还没登录 / 读错账本"的状态下跑，那条路径上面向 `member` 的断言恰恰不成立。

`plugin.mjs` 注册一个工具 `homehost_stock`，参数是 `command`（record/verify/report/month/import/remind，必填）、
`member`（必填，仅作断言：必须是当前登录成员，CLI 会比对，不一致即拒）、`draft`（record 用，可含 `setup` 类型标签）、`date`、`id`、`save`。
它只做一件事：把结构化参数翻成 CLI 的 argv，再原样回传 CLI 的 stdout/stderr 与退出码。
三条硬规矩因此是结构性成立的：

- 插件不写文件，落盘全部发生在 CLI 里（数据目录由 `src/tenant.js` 按**模块位置**解析，与 cwd 无关）；
- 插件**强制要求 `HOMEHOST_HOME`**：薄壳以 `cwd=插件所在目录`（profile 的 `node_modules/dsh-home-host`）起 CLI，
  `HOMEHOST_HOME` 没设时 CLI 会回落到包内 `./data`——一本空账本（读不到登录会话）而且就躺在 `node_modules` 里，
  重装插件即消失。所以 `execute()` 在 `HOMEHOST_HOME` 为空时直接报错拒跑，不会"跑通"一个假账本；
- **代码里没有 `--confirm` 这个开关**，结果与归因只能由人选定，工具层面无法自动化；
- 非零退出不抛异常、不改写文案，模型看到的就是 CLI 的原始报错（`error: member "nobody" not found` 就是它自己说的）。

**2026-12-25 实装机验**（DSH `0.3.0-rc.4`，装在 `D:\Tools\dsh`，`DSH_HOME=D:\Tools\dsh\home`）：

- `dsh --profile headless --dump-config` 末尾出现 `# == dsh-home-host` 段，我们的行被正确组合进插件树；
- `dsh plugin --profile headless list` 列出 `dsh-home-host@0.0.0`；
- 空跑 `dsh --profile headless` 不报 `1 entry did not activate`，即插件被真正激活；
- 直接用桩 ctx 调一次：注册出 `homehost_stock`，`execute({command:'report',member:'nobody'})` 返回
  `ok=false / code=1 / stderr="error: member \"nobody\" not found"`——参数校验、子进程、错误回传整条链路通了。

踩过的坑，写在这里省下一次排查：

1. **`package.json` 带 UTF-8 BOM 会被拒装**（`SyntaxError: Unexpected token '﻿'`）。dsh 对包描述做严格 JSON 校验，仓库里的 JSON 一律存无 BOM 的 UTF-8。
2. **`apply()` 不能返回普通对象**：cordis 把返回值当 effect（Disposable），返回 `{...}` 得到 `TypeError: Invalid effect`，插件被标 `did not activate`。要么不返回，要么返回真正的 disposer。
3. **必须是 ESM**：`@deepseek-ai/dsh-tools` 是 `type: module`，插件入口用 `.mjs`；`defineTool` 用动态 `import()` 加载，这样没有 dsh 依赖的仓库环境也能直接 import 本模块做单测。
4. **`file:` 指向目录装不上依赖**：目录形式只生成软链，pnpm 不会给软链目标装依赖，`import('@deepseek-ai/dsh-tools')` 直接解析失败。正确做法是 `npm pack` 出 tarball 再装：
   `dsh plugin --profile headless add -w 'file:D:/…/dsh-home-host-0.0.0.tgz'`（`-w` 是 profile 被当成 pnpm workspace root 时必须给的）。
5. **PATH 里 pnpm 的先后会炸 store**：Node 24 的 MSI 自带 corepack 版 `pnpm`，若它排在 `D:\Tools\dsh\node_modules\.bin` 前面，会报
   `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`（profile 记录的是 60）。调用 dsh 前把 dsh 自带的 pnpm 12.30.1 放在前面即可。
6. **`files` 白名单必须加**：否则 `npm pack` 会把 `data/<member>/stock/ledger/*.md` 一起打进包里。现在只发 `bin/ src/ index.js plugin.mjs cordis.patch.yml`。
7. **数据根会掉进 `node_modules`**：插件进程没设 `HOMEHOST_HOME` 时，`tenant.js` 按模块位置落到
   `node_modules/dsh-home-host/data`，表现是模型调用一律报 `--member alone is not a credential`（那本空账本里没有会话，
   不是身份逻辑坏了）。修法是在启动 dsh 的环境里设 `HOMEHOST_HOME` 并重启 dsh web；`plugin.mjs` 已在缺该变量时拒跑并给出这句提示。
   数据根是"运行时状态"而不是代码，`npm pack` 不会带上它，重装也不会丢——前提是它本来就在仓库外。

## 2026-12-26 真会话验通（补上上面「剩余一步」）

本机补了模型凭据（`DEEPSEEK_API_KEY`，海马中转 `ANTHROPIC_BASE_URL=https://api.haimacloud.com`）后，
用 `dsh --profile headless "<prompt>"` 让模型真的走了一次工具链：

- 模型先自己读了 `.dsh/skills/stock-reminder/SKILL.md`（触发词命中 → 读 skill → 调工具，顺序正确）；
- 再调 `homehost_stock`，返回 `shouldRemind=false / nextAction="nothing" / reasons=["not-trading-day"]`
  ——**这是真实数据根 `D:\dsh-data` 上的真实判断**（当天 2026-12-26 是周六），不是桩；
- 另起一轮让模型调 `homehost_doctor`：七项全部返回，`ledger` 如实报出 `alice: 0 天（空账本）`
  ——自检工具在真实环境里可用，模型也确实会用它回答"为什么看不到记录"；
- 同一轮里 `HOMEHOST_HOME` 未设时的分支也验过：调用被拒并回到上面第 7 条那句话，不会读出空账本。

所以「工具被注册、调用链通」到「模型真的会用、并且读的是生产账本」这一段已经闭合。
剩下的是产品侧 dogfood（连续 5 个交易日真实填写），不是工程缺口。


在此之前，三个 skill 可以直接放进任意项目的 `.dsh/skills/`，或由编辑器/代理按同一份文本执行。
