# DSH 插件薄壳（对话层）契约

薄壳只做三件事：**触发、追问、确认**。它永不写文件、永不判定命中、永不替用户写预期结论。
落盘、校验、取数与统计全部在本地 `homehost` CLI 核心内完成（见 [04-platform-architecture.md](04-platform-architecture.md)）。

## 目录约定

```
.dsh/skills/
├── stock-record/SKILL.md          盘后写预期
├── stock-verify/SKILL.md          次日回填
└── stock-weekly-report/SKILL.md   自然周周报
```

- `SKILL.md` 以 YAML frontmatter 开头，至少含 `name`（kebab-case，须与目录名一致）与 `description`。
- 项目根是含 `.git` 的最近祖先目录；`<项目根>/.dsh/skills` 属于优先级最高的一档 skill 扫描目录
  （同级还有 `.agents/skills`、用户级 skill 目录等）。名称冲突时优先级高者生效。
- 上述目录位置与 rank 来自 DSH 的公开文档（截至 2026-12-25），本机未安装 DSH，
  **尚未在本机实测**。安装后应先用一次真实对话验证触发是否命中。

## 触发词与命令映射

| Skill | 触发示例 | 调用的 CLI |
|---|---|---|
| `stock-record` | 写复盘 / 记一条预期 / 今天的判断记一下 | `homehost stock record --member <m> --draft '<json>'` |
| `stock-verify` | 回填 / 昨天那条怎么样 / 这条算命中吗 | `homehost stock verify --member <m> --date <d>` → 人确认后 `--confirm --id … --result … --attribution …` |
| `stock-weekly-report` | 周报 / 这周复盘情况 / 把握分有没有用 | `homehost stock report --member <m> [--date <d>] [--save]` |

## 三条不可协商的分工

1. **落盘只走 CLI**。Skill 里没有任何「写 `ledger/*.md`」的指令，只有命令调用。
2. **模型只看上下文包**。`verify` 下发的只有 `statement / invalidation / check` 三个字段
   （由 `tenant.json` 的 `contextProviders.verify` 声明并经 `context.js` 过滤），不含把握分与整本台账。
3. **判定与归因由人单选**。`--confirm` 只能由用户在对话里明确选定后执行；候选仅是参考。

## 失败即真相

CLI 的报错文案是给用户看的：薄壳应原样回述并按提示补问，不得篡改用户原始表述来「跑通」。
取数失败一律呈现为「取不到」，禁止用记忆价、估算价或猜测值填充。

## 尚未完成：bundle 与安装

真正的「插件包」形态是一个 npm 包，在 `package.json` 里声明
`"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，由
`dsh plugin --profile <name> add <包名>` 装进 profile 的 `node_modules` 并对账进 bundles 列表。
插件的运行时代码形如 `export const name` / `export const inject` / `export async function apply(ctx, config)`。

这一步**暂缓**，原因很具体：本机没有安装 `dsh`（`Get-Command dsh` 为空，也没有 `$DSH_HOME`），
写出来的 `cordis.patch.yml` 无法对账、无法验证，属于「看起来完整但装不上」的假交付。
等有 DSH 运行环境后，按以下顺序补：

1. 先只做 `apply(ctx)` 里注册一个命令/工具，确认能在真实会话里被调用；
2. 再补 `cordis.patch.yml` 与 `dsh.bundle` 声明，用 `dsh plugin --profile add` 实装一次；
3. 最后才把上面的 skill 打包进 bundle，避免两份触发词漂移。

在此之前，三个 skill 可以直接放进任意项目的 `.dsh/skills/`，或由编辑器/代理按同一份文本执行。
