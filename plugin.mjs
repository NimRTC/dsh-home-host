import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// DSH 插件入口（ESM：@deepseek-ai/dsh-tools 是 type: module）。
//
// 分工铁律：插件只负责把结构化参数翻译成 CLI 命令行，落盘全部由 CLI 完成。
// 插件自己不写文件、不缓存行情、不做任何"顺手补全"。

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'bin', 'homehost.js');

/** Cordis 插件名。 */
export const name = 'dsh-home-host';

/** 注册工具需要 ctx.tools。 */
export const inject = ['tools'];

/** 工具返回值：CLI 的原始输出原样回传，便于模型按真实报错追问。 */
const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: { type: 'string', required: true },
    ok: { type: 'boolean', required: true },
    code: { type: 'integer', required: true },
    stdout: { type: 'string', required: true },
    stderr: { type: 'string', required: true },
  },
};

/**
 * 数据根：只认环境变量 `HOMEHOST_HOME`。
 *
 * 为什么必须有、且必须是绝对路径：插件是装在 profile 的 node_modules 里的，工作目录就是安装目录。
 * 要是让 CLI 用默认的 `./data`，账本会落在 node_modules/dsh-home-host/data —— 一次重装/升级插件
 * 账本就跟着没了。这与 README「数据根不该和代码同生共死」是同一条规矩，只是换了个入口。
 * @param {NodeJS.ProcessEnv} env 环境变量，测试可注入。
 * @returns {string|null} 数据根绝对路径；未设置时返回 null（由调用方报错，不猜默认值）。
 */
export function dataRoot(env = process.env) {
  const value = String(env.HOMEHOST_HOME ?? '').trim();
  return value || null;
}

/**
 * 把参数翻成 argv。缺必填项时直接抛错，错误文案本身就是给模型的教学提示。
 * 导出是为了单测能在没有 dsh 依赖的环境里直接校验命令行拼装。
 * @param {object} args 已通过 schema 校验的参数。
 * @param {{home?: string}} [opts] home 为数据根绝对路径（来自 HOMEHOST_HOME），显式传给 CLI。
 * @returns {string[]} homehost 的子命令与开关。
 */
export function buildArgv(args, opts = {}) {
  const { command, member, date, id, draft, save, from, resolve, confirm, log } = args;
  const argv = ['stock', command, '--member', member];

  if (command === 'record') {
    if (draft === undefined) {
      throw new Error(
        'record 缺 draft：五要素（标的/预期/失效条件/把握分 1-5/验证时点）必须一次问齐，' +
          '不要替用户猜。draft 形如 {"target":"…","expectation":"…","invalidation":"…","confidence":3,"verifyAt":"YYYY-MM-DD"}',
      );
    }
    argv.push('--draft', JSON.stringify(draft));
  }

  if (command === 'verify' && date !== undefined) argv.push('--date', date);
  if (command === 'verify' && id !== undefined) argv.push('--id', id);
  if (command === 'report' && date !== undefined) argv.push('--date', date);
  if (command === 'report' && save === true) argv.push('--save');
  if (command === 'month' && date !== undefined) argv.push('--date', date);
  if (command === 'month' && save === true) argv.push('--save');

  if (command === 'remind' && date !== undefined) argv.push('--date', date);
  if (command === 'remind' && log === true) argv.push('--log');

  if (command === 'fills') {
    if (from === undefined) {
      throw new Error(
        'fills 缺 from：需要成交明细文件路径（券商导出的 CSV/JSON，或你把截图里的成交行整理成的文件）。' +
          '只给用户明确指出的那个文件，不要去券商客户端或别处抓。默认干跑，落盘由用户自己加 --confirm。',
      );
    }
    argv.push('--from', from);
    if (date !== undefined) argv.push('--date', date);
  }

  if (command === 'review') {
    if (date !== undefined) argv.push('--date', date);
    if (save === true) argv.push('--save');
  }

  if (command === 'import') {
    if (from === undefined) {
      throw new Error(
        'import 缺 from：需要面板导出的文件路径（ReviewSnapshot JSON，或按约定列写的 CSV/截图识别结果）。' +
          '先干跑看清哪些条目缺把握分或条件句，再决定是否 --confirm。',
      );
    }
    argv.push('--from', from);
    if (resolve !== undefined) argv.push('--resolve', resolve);
    if (date !== undefined) argv.push('--date', date);
    if (confirm === true) argv.push('--confirm');
  }

  // 数据根显式传：一来不依赖 CLI 恰好在同一进程环境里读到同一个 HOMEHOST_HOME，
  // 二来报错和日志里能看见到底读的是哪本账。
  if (opts.home) argv.push('--home', opts.home);

  return argv;
}

/**
 * `homehost doctor` 的 argv。它不需要 member：这正是它的用途——登不上、读不到账本的时候也要能跑。
 * @param {{json?: boolean}} [args]
 * @param {{home?: string}} [opts]
 * @returns {string[]}
 */
export function buildDoctorArgv(args = {}, opts = {}) {
  const argv = ['doctor'];
  if (args.json !== false) argv.push('--json');
  if (opts.home) argv.push('--home', opts.home);
  return argv;
}

/**
 * 跑一次 CLI。非零退出不抛异常，而是把 stderr 交给模型自己读——"失败即真相"。
 * @param {string[]} argv 子命令与开关。
 * @returns {Promise<{code: number, stdout: string, stderr: string, ok: boolean}>} 原始结果。
 */
function runCli(argv) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...argv],
      { cwd: HERE, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '', ok: code === 0 });
      },
    );
  });
}

/**
 * 注册 homehost_stock 工具。
 *
 * defineTool 用动态 import：这样在没有 dsh 依赖的普通仓库环境里，
 * 本模块仍可被单测直接 import，只校验命令行拼装而不碰 dsh。
 * @param {object} ctx cordis 上下文，需要 tools 服务。
 */
export async function apply(ctx) {
  let defineTool;
  try {
    ({ defineTool } = await import('@deepseek-ai/dsh-tools'));
  } catch (error) {
    throw new Error(
      'dsh-home-host 需要 @deepseek-ai/dsh-tools 才能注册工具；' +
        '请用 `dsh plugin --profile <name> add -w file:<tarball>` 安装本包，让 pnpm 一并装上它的依赖。' +
        `原始错误：${error && error.message}`,
    );
  }
  ctx.tools.register(
    defineTool({
      name: 'homehost_stock',
      description:
        'Run the local stock-review ledger (homehost CLI) for the logged-in member: record a post-close ' +
        'plan entry, build a next-day verification draft, render the natural-week report, render the ' +
        'natural-month report by setup type, dry-run/confirm a one-way import of an external next-day ' +
        'list file the user points at, dry-run the fills (actual trades) file the user points at, review ' +
        'plan-vs-execution for one day, or run the post-close reminder. The CLI owns all writes and owns ' +
        'identity: it acts as the machine login session and rejects the call when `member` does not match ' +
        'it, so this tool can never switch members. It never passes --confirm, because recording trades ' +
        'and choosing the result/attribution are human decisions that must not be automated.',
      parameters: {
        command: {
          type: 'string',
          enum: ['record', 'verify', 'report', 'month', 'import', 'fills', 'review', 'remind'],
          required: true,
          description:
            'record = write today\'s plan entry; verify = build the backfill draft for one entry (no --confirm); ' +
            'report = render the natural-week report (Mon–Sun); month = render the natural-month report with ' +
            'per-setup hit rates; import = dry-run a one-way import of the list file the user names (no --confirm); ' +
            'fills = dry-run registering the actual-trades file the user names (no --confirm); ' +
            'review = compare that day\'s plan against its fills and classify each line as planned-executed / ' +
            'planned-missed / adhoc (off-plan) / plan-only, with T+1 and 3-day outcomes; ' +
            'remind = post-close check for a trading day (is it a trading day, has today been recorded, what is ' +
            'due for backfill) — it never generates or writes a plan, it only tells the user what to do next.',
        },
        member: {
          type: 'string',
          required: true,
          description:
            'Member whose ledger the user expects. This is an assertion, not a credential: the CLI resolves ' +
            'the acting member from the machine login session and rejects the call on mismatch. Never invent ' +
            'or switch a member here; if the session is missing, ask the user to run `homehost member login`.',
        },
        draft: {
          type: 'object',
          additionalProperties: true,
          description:
            'record only. The five elements as one object: target, expectation, invalidation, confidence (1-5), ' +
            'verifyAt (YYYY-MM-DD, not earlier than the record date). Optional `action` is what the user plans to ' +
            'do (买入 / 加仓 / 减仓 / 清仓 / 不动 / 观察) — without it nobody can judge "did they follow the plan"; ' +
            'optional `why` is one sentence on why this name rather than another in the same sector (max 120 ' +
            'chars); optional `hold` says how this position will be handled — 短线 (stop at about -4%%) / 长线 ' +
            '(add on weakness while the thesis holds) / 底仓做T (intraday round trip on an existing position); ' +
            'optional `setup` labels the playbook and must be one of 趋势跟随 / 事件驱动 / 超跌反弹 / ' +
            '板块轮动 / 逆势防守. Omit rather than inventing any of them, and never invent the five elements.',
        },
        date: {
          type: 'string',
          description:
            'verify/report/month only. Ledger date in YYYY-MM-DD; report/month treat it as "the week/month ' +
            'containing this day"; verify defaults to today.',
        },
        id: {
          type: 'string',
          description: 'verify only. Expectation id to build a draft for, when several entries share a day.',
        },
        save: {
          type: 'boolean',
          description:
            'report/month only. Write the rendered report next to the ledger (reports/<monday>.md or ' +
            'reports/month-YYYY-MM.md) instead of only printing it.',
        },
        from: {
          type: 'string',
          description:
            'import only. Path to the panel export: dsh-stock-panel writes a ReviewSnapshot JSON ' +
            '(localStorage `dsh-stock-panel:review:v2`, or the DSH storage domain `stock-panel`). ' +
            'A CSV with target/expectation/invalidation/confidence/verifyAt columns, or the rows you read out of ' +
            'a screenshot, also work. The panel has no 把握分, so those rows stay blocked until a human supplies it.',
        },
        resolve: {
          type: 'string',
          description:
            'import only. Path to a JSON object {"<source id or #index>": {confidence, expectation, ' +
            'invalidation, setup, verifyAt}} carrying the human judgement for blocked rows. When the source is a ' +
            'screenshot, write the rows you read into this shape — never invent confidence or type labels.',
        },
        log: {
          type: 'boolean',
          description:
            'remind only. Append one line to <member>/stock/reminders/YYYY-MM.log when the reminder actually ' +
            'fires, so a scheduled run leaves an auditable trace. Silence stays silent.',
        },
      },
      output: {
        schema: RESULT_SCHEMA,
        render: (_args, value) => [
          {
            type: 'text',
            text: value.ok ? value.stdout : `${value.stdout}\n${value.stderr}`.trim(),
          },
        ],
      },
      async execute(args) {
        const home = dataRoot();
        if (!home) {
          throw new Error(
            'HOMEHOST_HOME 未设置：本工具不知道该读写哪本账，拒绝执行。' +
              '插件跑在安装目录里，若回落到默认 ./data，账本会落在 node_modules 下，重装插件就没了。' +
              '请把 HOMEHOST_HOME 设成仓库外的数据根（如 D:\\dsh-data），然后重启 dsh web。',
          );
        }
        const argv = buildArgv(args, { home });
        const result = await runCli(argv);
        return { command: args.command, ...result };
      },
    }),
  );

  // 第二个工具：环境自检。单独一个工具而不是加 command 枚举，是因为它必须能在
  // "还没登录 / 读错账本" 的状态下跑——那条路径恰恰不允许要求 member。
  ctx.tools.register(
    defineTool({
      name: 'homehost_doctor',
      description:
        'Run `homehost doctor` for the local stock-review home host: a read-only environment self-check ' +
        '(node runtime, data root, member sessions, ledger sizes, timezone, trading calendar, scheduled ' +
        'reminder). Use it when the user says the ledger looks empty, records are missing, reminders never ' +
        'fire, or a tool call failed with an error that looks like an installation problem. It needs no ' +
        'member and writes only a throwaway probe file inside the data root; report its findings verbatim ' +
        'and follow the hints it prints.',
      parameters: {},
      output: {
        schema: RESULT_SCHEMA,
        render: (_args, value) => [
          {
            type: 'text',
            text: value.ok ? value.stdout : `${value.stdout}\n${value.stderr}`.trim(),
          },
        ],
      },
      async execute() {
        const home = dataRoot();
        if (!home) {
          throw new Error(
            'HOMEHOST_HOME 未设置：不知道要检查哪一本账。' +
              '请把 HOMEHOST_HOME 设成仓库外的数据根（如 D:\\dsh-data），然后重启 dsh web。',
          );
        }
        const result = await runCli(buildDoctorArgv({ json: true }, { home }));
        return { command: 'doctor', ...result };
      },
    }),
  );
}
