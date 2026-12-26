# 路线图

平台骨架与账本业务的边界见 [04-platform-architecture.md](04-platform-architecture.md)：成员×应用双层租户、OS 无关成员身份是起点即有的设计（非远期扩展），DSH 插件薄壳 + 本地 CLI 核心是唯一运行形态。

## 阶段 0：真实使用验证（第 1–2 周）

### 前置：CLI 骨架定版

- [x] 成员管理（注册表、PIN 哈希、会话）与租户命名空间策略、`tenant.json` 清单校验
- [x] 能力白名单校验与上下文包构建/审计流水
- [x] 骨架测试：双成员双应用隔离、路径穿越拒绝、上下文包不含未声明字段与密钥（临时目录、`node:test`）
- [x] CLI 命令面定版：`homehost member …`、`homehost app …`、`homehost stock record|verify|report`

骨架测试全绿后才进入下述账本流程；骨架验收即多成员隔离验收，不是「以后再补」。

- [x] 定版台账模板与归因 taxonomy（五选一）
- [x] 盘后记录 skill 与次日回填 skill（DSH 插件薄壳追问/编排，CLI 落盘与回填；契约见 [05-dsh-shell.md](05-dsh-shell.md)）
- [x] 周报生成脚本（`homehost stock report`）
- [ ] 连续 5 个交易日真实填写（本人 dogfood）

**出口条件**：第 1 周新版标准全部满足（见 01-mvp-spec.md 验收标准），含平台隔离项。

## 阶段 1：开源首发（第 3–4 周）

- [x] README 与脱敏示例周报（只给统计表，不给真实持仓与标的原文；示例周报由示例台账真实生成，人工栏位留空）
- [x] 安装说明：DSH 插件安装命令、数据源配置（免费源默认即可跑；`npm pack` + `dsh plugin add`，见 [05-dsh-shell.md](05-dsh-shell.md)）
- [x] bundle 形态落地与实装验证（`dsh.bundle.patch` + `cordis.patch.yml` + `plugin.mjs` 注册 `homehost_stock` 工具，`dsh plugin add` 装进 profile 并激活；真实会话里尚未跑过，见 [05-dsh-shell.md](05-dsh-shell.md)）
- [x] 示例台账文件（虚构标的 `DEMO-*`，8 条覆盖命中/部分命中/未命中/未回填；`test/examples.test.js` 走真实 report 路径校验）
- [x] GitHub 仓库发布：`dsh-home-host`（原 `dsh-stock-fupan` 改名，股票复盘为首个应用，入口 `homehost stock …`；CI 跑 Ubuntu + Windows 双平台）

## 阶段 2：生态互补（第 5–8 周）

- [x] 导入 `dsh-stock-panel` 次日预期清单（单向，`homehost stock import`）：
      对方实际产物是 `ReviewSnapshot` JSON（localStorage `dsh-stock-panel:review:v2` / DSH 存储域
      `stock-panel`），CSV 与截图作兜底；面板没有把握分、`scenario` 也不是条件句，因此导入默认干跑、
      缺项进 `blocked`，人工用 resolve 文件补齐后才 `--confirm`；导入条目多一行 `- 来源: dsh-stock-panel`，
      当日上限仍为 5 条（超限整批拒绝，不写半批）；同日重复导入按面板 `来源ID` 或「标的代码 + 预期原文」
      指纹判重，重跑幂等（重复条目会灌水命中率分母，必须在导入端挡住而不是事后人工删）。
      **2026-12-26 调整**：这条链路降级为「兼容格式」。本人评估面板侧是人工手写、实际使用频率低、
      没有形成长期验证，因此不再把它当「明日计划」的主入口；导入保留为通用能力（用户给什么文件导什么），
      新功能不再围绕 `ReviewSnapshot` 字段设计。下一个正式入口是「按规则由程序生成剧本」，
      前提是把本人真在用的 2–3 条判断写成可执行规则——未开始
- [x] 月报：按 setup 类型（人工标签）统计命中率与样本量，把握分校准曲线（`homehost stock month`；
      五类标签 趋势跟随 / 事件驱动 / 超跌反弹 / 板块轮动 / 逆势防守，老条目计入「未标注」；
      新增命令走 `homehost app upgrade` 显式加白，不自动放宽租户能力）
- [x] 工作日盘后提醒（`homehost stock remind` + 计划任务，不自动生成预期）：
      交易日/今天记没记/哪几条到期与逾期都由 CLI 用同一份日历与台账判断，定时器只负责到点跑命令；
      没到收盘不发、非交易日安静退出（但有欠账仍会说），`--log` 只在真提醒时留一行审计；
      Windows 用 `scripts/reminder-windows.ps1` 注册周一至周五 15:10 计划任务，Linux 用
      `scripts/reminder-linux.sh` 写 crontab（同一口径、幂等、拒绝临时目录里的 node、拒绝非 +0800 时区）
- [x] 环境自检（`homehost doctor`）：node / 数据根 / 身份 / 账本 / 时区 / 日历 / 提醒七项一次查完。
      触发点是实际踩过的三类坑都"安装时安静、用起来才失败"——账本读成 `node_modules` 里那本空的、
      定时器落在 UTC 机器上、定时任务用的 node 在临时目录里被清理。检查项里最有用的是**读回计划任务 /
      crontab 的命令行，比对它的 `--home` 与当前数据根是不是同一本账**；doctor 不需要登录（登不上时也能跑），
      `--json` 给模型/脚本读，有 fail 项退出码 1；DSH 侧另注册 `homehost_doctor` 工具，让模型能自己诊断"为什么看不到记录"

**去留评审（第 6–8 周）**：

1. 20 个交易日使用留存；
2. 把握分分桶区分度。

两项通过 → 进入阶段 3；一项不过 → 冻结为个人脚本，仓库转存档说明，不硬推获星。

## 阶段 2.5：交易计划 → 成交 → 复盘（设计稿，2026-12-26 提出）

本人把目标重新表述为：「收盘后定交易计划 → 次日按计划执行 → 收盘后复盘是否执行、
临时起意是赚是亏」。这比原来的"预期命中率"更贴近他真正想改的东西（执行力），
设计见 [06-trade-review.md](06-trade-review.md)。

- [x] 设计稿：三段流程、`--action` 计划动作、`fills` 成交登记（含券商 0 价行过滤与判重）、
      `review` 四分类（计划内执行 / 计划内未执行 / 临时单 / 不动观察）、结果口径与红线
- [ ] P1：`stock fills` + `stock review` 四分类（不含胜负）
- [ ] P2：临时单 vs 计划单 胜负对比（需收盘价）+ 并入周报
- [ ] P3：按规则生成交易计划（**阻塞：待本人给 2–3 条真在用的判断规则**）

## 阶段 3：可选深化（通过评审后）
- [ ] Web 视图：账本浏览、校准曲线图（只读展示，不做行情）
- [ ] 与执行台双向联动评估（需对方导出稳定后单向优先）
- [ ] 多账本对照：同一标的不同把握分预期并存时的冲突提示

## 不做清单（长期）

- 行情/K 线/盯盘、选股/回测、荐股/预测、真实交易接口——生态已有头部或涉及合规红线，永不进入路线图。
