'use strict';

// DSH plugin 入口。cordis 约定：导出对象带 apply(ctx, config)。
//
// 现状：只完成"能被 profile 加载且不报错"这一层，不注册工具、不读写文件。
// 按 docs/05-dsh-shell.md 的补齐顺序，下一步才是把 homehost 的子命令
// 包成结构化工具（需要先定 tools API 的调用形态）。
//
// 注意：apply 的返回值会被 cordis 当成 effect（Disposable）。
// 这里刻意不返回任何东西，返回普通对象会触发 "TypeError: Invalid effect"，
// 插件会被判定为 did not activate —— 实测踩过一次。
//
// 三条硬规矩在插件层同样成立：
// 1. 落盘只走 CLI，插件永不写文件；
// 2. 模型只收 context.buildContextPacket 出的包；
// 3. 取数过 policy 白名单、路径过 tenantDir + assertInside。

module.exports = {
  name: 'dsh-home-host',

  // 不 inject 任何服务：这一版插件不需要 ctx 里的能力。
  apply() {
    // 空实现。等接 tools API 时，这里改成注册工具并返回其 disposer。
  },
};
