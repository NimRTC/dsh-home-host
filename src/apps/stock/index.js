'use strict';

const context = require('../../context');
const policy = require('../../policy');
const ledger = require('./ledger');
const quotes = require('./quotes');
const weeklyReport = require('./report');
const importer = require('./importer');
const fills = require('./fills');
const positionsStore = require('./positions');
const review = require('./review');
const reminder = require('./remind');
const { RESULTS, ATTRIBUTIONS, SETUPS, UNTAGGED_SETUP, ACTIONS, HOLD_KINDS } = require('./taxonomy');

const APP = 'stock';

const manifest = {
  app: APP,
  schemaVersion: 1,
  capabilities: {
    // Provider whitelist, not a single implementation. The kernel only checks
    // that the app stays inside this list; picking a provider is an app detail.
    dataSources: ['tencent', 'eastmoney', 'akshare'],
    network: ['public-quotes'],
    commands: ['record', 'verify', 'report', 'month', 'import', 'remind', 'fills', 'review', 'position'],
  },
  contextProviders: {
    record: ['draft'],
    verify: ['statement', 'invalidation', 'check'],
    report: ['stats'],
    month: ['stats'],
  },
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONDITION_RE = /(若|如果|一旦|假如|倘若|除非|当)/;
const CONSEQUENT_RE = /(则|就|即可|才算|才可|可看|便可)/;
const UNCONDITIONAL_RE = /(看好|看空|有望|必涨|必跌|稳赚|肯定涨|肯定跌)/;


const MA5_RE = /MA\s*5|5\s*日均?线/i;

function pad(n) {
  return String(n).padStart(2, '0');
}

function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function assertDate(value, kind) {
  if (typeof value !== 'string' || !DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new Error(`invalid ${kind} "${value}": expected YYYY-MM-DD`);
  }
  return value;
}

function str(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`missing required field "${name}"`);
  return value.trim();
}

function checkExpectation(text) {
  const bad = text.match(UNCONDITIONAL_RE);
  if (bad) throw new Error(`预期含无条件表述「${bad[0]}」：请改写成「若…则…」的可证伪条件句`);
  if (!CONDITION_RE.test(text)) throw new Error('预期必须是条件句：缺少条件词（若 / 如果 / 一旦 / 当 …）');
  if (!CONSEQUENT_RE.test(text)) throw new Error('预期必须是条件句：缺少结论词（则 / 就 / 才 …）');
}

/** Validate the five elements. Refuses to produce a partial entry. */
function normalizeDraft(input = {}, { date }) {
  const target = str(input.target, 'target');
  const expectation = str(input.expectation, 'expectation');
  const invalidation = str(input.invalidation, 'invalidation');
  if (input.confidence === undefined || input.confidence === null || input.confidence === '') {
    throw new Error('missing required field "confidence"');
  }
  const confidence = Number(input.confidence);
  if (!Number.isInteger(confidence) || confidence < 1 || confidence > 5) {
    throw new Error(`把握分必须是 1–5 的整数，收到「${input.confidence}」`);
  }
  const verifyAt = str(input.verifyAt, 'verifyAt');
  const found = verifyAt.match(/\d{4}-\d{2}-\d{2}/);
  if (!found) throw new Error(`invalid verifyAt "${verifyAt}": 需含 YYYY-MM-DD`);
  assertDate(found[0], 'verifyAt');
  if (found[0] < date) throw new Error(`verifyAt ${found[0]} 早于记录日 ${date}`);
  checkExpectation(expectation);
  const setupRaw = input.setup === undefined || input.setup === null ? '' : String(input.setup).trim();
  const setup = setupRaw || UNTAGGED_SETUP;
  if (setup !== UNTAGGED_SETUP && !SETUPS.includes(setup)) {
    throw new Error(`类型必须是 ${SETUPS.join(' / ')}（省略则记「${UNTAGGED_SETUP}」），收到「${setup}」`);
  }
  // 动作可选：不写就只记「预期」，写了才能判「按没按计划执行」。只收六个法定值。
  const actionRaw = input.action === undefined || input.action === null ? '' : String(input.action).trim();
  let action = null;
  if (actionRaw) {
    if (!ACTIONS.includes(actionRaw)) {
      throw new Error(`动作必须是 ${ACTIONS.join(' / ')}（省略则不写这一行），收到「${actionRaw}」`);
    }
    action = actionRaw;
  }
  // 选票理由：为什么是这一只，而不是板块里别的。一句话，人话，不设枚举——
  // 同一件事造两套标签（类型 + 理由tag）迟早打架；可统计的轴仍然是「类型」。
  const whyRaw = input.why === undefined || input.why === null ? '' : String(input.why).trim();
  if (whyRaw.length > 120) throw new Error(`选票理由太长（${whyRaw.length} 字）：一句话说清为什么是这只，不要写成小作文`);
  // 持仓性质：决定「跌了怎么办」。同票可同时有长线底仓与日内 T，所以它属于这一笔。
  const holdRaw = input.hold === undefined || input.hold === null ? '' : String(input.hold).trim();
  let hold = null;
  if (holdRaw) {
    if (!HOLD_KINDS.includes(holdRaw)) {
      throw new Error(`持仓性质必须是 ${HOLD_KINDS.join(' / ')}（省略则不写这一行），收到「${holdRaw}」`);
    }
    hold = holdRaw;
  }
  return { target, setup, action, why: whyRaw || null, hold, expectation, invalidation, confidence, verifyAt };
}

/** F1: append one entry to data/<member>/stock/ledger/YYYY-MM-DD.md. */
function record({ home, member, draft = {}, date = localDate(), now = new Date() }) {
  assertDate(date, 'date');
  const entry = normalizeDraft(draft, { date });
  const res = ledger.appendEntry({
    home, member, date,
    entry: { ...entry, id: draft.id ? String(draft.id) : undefined },
  });
  return {
    app: APP,
    command: 'record',
    status: 'recorded',
    id: res.id,
    date,
    setup: entry.setup,
    action: entry.action,
    why: entry.why,
    hold: entry.hold,
    file: res.file,
    entries: res.count,
    remaining: res.remaining,
    recordedAt: now.toISOString(),
  };
}

/**
 * F3: build the backfill draft for one entry (objective data only), or
 * confirm a human decision and append it.
 * The model never writes here: it receives `context` and may only propose.
 */
async function verify({ home, member, tenant, flags = {}, deps = {} }) {
  const date = flags.date ? assertDate(String(flags.date), 'date') : localDate();
  const confirm = flags.confirm === true || flags.confirm === 'true';

  if (confirm) {
    const id = str(flags.id, 'id');
    const result = str(flags.result, 'result');
    if (!RESULTS.includes(result)) throw new Error(`result 必须是 ${RESULTS.join(' / ')}`);
    const attribution = flags.attribution ? String(flags.attribution) : null;
    if (attribution && !ATTRIBUTIONS.includes(attribution)) {
      throw new Error(`归因必须是 ${ATTRIBUTIONS.join(' / ')}（单选），收到「${attribution}」`);
    }
    if (!attribution && result !== '未验证') {
      throw new Error(`回填需单选归因：${ATTRIBUTIONS.join(' / ')}`);
    }
    const filled = ledger.fillVerify({
      home, member, date, id, result, attribution,
      note: flags.note ? String(flags.note) : null,
    });
    return { app: APP, command: 'verify', status: 'verified', ...filled };
  }

  const { lines, text } = ledger.readLedger(home, member, date);
  if (!text) throw new Error(`ledger not found for ${date}: 先 record 再 verify`);

  let entry;
  if (flags.id) {
    entry = ledger.findEntry(lines, String(flags.id));
    if (!entry) throw new Error(`entry "${flags.id}" not found in ${date}.md`);
  } else {
    const pending = ledger.pendingEntries(lines);
    if (pending.length === 0) {
      return { app: APP, command: 'verify', status: 'nothing-pending', date };
    }
    entry = pending[0];
  }

  const fieldText = (prefix) => {
    const hit = entry.body.find((b) => b.line.startsWith(prefix));
    return hit ? hit.line.slice(prefix.length).trim() : null;
  };
  const target = fieldText('- 标的:');
  const expectation = fieldText('- 预期:');
  const invalidation = fieldText('- 失效条件:');
  const verifyAt = fieldText('- 验证时点:');
  const verifyDate = (String(verifyAt).match(/\d{4}-\d{2}-\d{2}/) || [])[0] || null;

  const code = quotes.extractCode(target);
  let check = null;
  let reason = null;

  if (!code) {
    reason = '目标无可识别 6 位代码（板块类预期需人工判定）';
  } else if (!verifyDate) {
    reason = `验证时点无可识别日期：「${verifyAt}」`;
  } else {
    try {
      policy.assertDataSource(tenant, 'tencent');
      policy.assertNetwork(tenant, 'public-quotes');
      const series = await quotes.fetchDaily(code, { fetchImpl: deps.fetchImpl });
      const ind = quotes.indicatorsAt(series, verifyDate);
      if (!ind) {
        reason = `数据源无 ${verifyDate} 收盘数据（非交易日或尚未收盘）`;
      } else {
        check = { ...ind, provider: series.provider, adjust: series.adjust };
      }
    } catch (err) {
      reason = `取数失败（tencent）：${err.message}`;
    }
  }

  // Only the declared fields go out; secrets and the rest of the ledger never do.
  const packet = context.buildContextPacket(tenant, {
    home, member, app: APP, task: 'verify', model: 'dsh-shell',
    fields: { statement: expectation, invalidation, check },
  });

  let suggested;
  if (!check) {
    suggested = { result: '未验证', basis: reason, attributionCandidates: [] };
  } else if (check.breakdownMa5 === true && MA5_RE.test(String(invalidation))) {
    suggested = {
      result: '未命中',
      basis: `失效条件含 MA5，收盘 ${check.close} < MA5 ${check.ma5}`,
      attributionCandidates: ATTRIBUTIONS,
    };
  } else if (check.aboveMa5 === true && MA5_RE.test(String(expectation))) {
    suggested = {
      result: '命中',
      basis: `预期含站上 MA5，收盘 ${check.close} > MA5 ${check.ma5}`,
      attributionCandidates: ATTRIBUTIONS,
    };
  } else {
    suggested = {
      result: null,
      basis: '条件涉及板块同步度或其他指标，需人工判断（候选仅供参考）',
      attributionCandidates: ATTRIBUTIONS,
    };
  }

  return {
    app: APP,
    command: 'verify',
    status: 'draft',
    id: entry.id,
    recordDate: date,
    verifyDate,
    target,
    code,
    check,
    reason,
    suggested,
    context: packet,
    note: '候选仅供参考；结果与归因须由人 --confirm 单选落盘',
  };
}

async function runPlaceholder({ command }) {
  return { app: APP, command, status: 'skeleton-placeholder' };
}

/** F4/F5/F6: weekly report for the natural week containing `date`. */
async function report({ home, member, tenant, flags = {}, deps = {} }) {
  const date = flags.date ? assertDate(String(flags.date), 'date') : localDate();
  return weeklyReport.buildWeekReport({
    home, member, tenant, date,
    save: flags.save === true || flags.save === 'true',
    deps,
  });
}

/** 阶段 2：自然月报，按 setup 类型看命中率与样本量。 */
async function month({ home, member, tenant, flags = {}, deps = {} }) {
  const date = flags.date ? assertDate(String(flags.date), 'date') : localDate();
  return weeklyReport.buildMonthReport({
    home, member, tenant, date,
    save: flags.save === true || flags.save === 'true',
    deps,
  });
}

/**
 * 阶段 2：从 dsh-stock-panel 单向导入次日预期清单。
 * 默认干跑（只读外部文件、不动台账）；--confirm 才落盘，且条目带「来源」行。
 */
async function importList({ home, member, flags = {} }) {
  const date = flags.date ? assertDate(String(flags.date), 'date') : null;
  if (!flags.from || flags.from === true) throw new Error('--from 需要面板导出文件路径（ReviewSnapshot JSON / CSV）');
  const result = importer.buildImport({
    home,
    member,
    date,
    from: String(flags.from),
    resolve: flags.resolve && flags.resolve !== true ? String(flags.resolve) : null,
    confirm: flags.confirm === true || flags.confirm === 'true',
  });
  return { app: APP, command: 'import', ...result };
}

/** 阶段 2.5：登记实际成交（干跑默认，--confirm 才落盘）。 */
function fillsCmd({ home, member, flags = {} }) {
  if (!flags.from || flags.from === true) throw new Error('--from 需要成交明细文件（券商导出 CSV / JSON，或截图整理出的行）');
  return fills.buildFills({
    home,
    member,
    date: flags.date && flags.date !== true ? String(flags.date) : null,
    from: String(flags.from),
    confirm: flags.confirm === true || flags.confirm === 'true',
  });
}

/**
 * 持仓性质登记（2026-12-27 加）。
 *
 * 为什么要一条独立命令：止损与时限挂在「这一仓」上，不是挂在某天的计划条目上。
 * 之前只能在写计划时顺带记持仓性质，于是「某天没写计划」就等于「这仓没有处置口径」，
 * 止损线算不出来——而止损是每天都要看的。
 */
function positionCmd({ home, member, flags = {} }) {
  const code = flags.symbol || flags.code;
  if (!code || code === true) {
    const map = positionsStore.readPositions(home, member);
    return {
      app: APP,
      command: 'position',
      status: 'ok',
      positions: [...map.entries()].map(([c, row]) => ({ code: c, ...row })),
      hint: '登记：stock position --symbol 603893 --hold 短线 [--note 一句话] [--days 3]；声明等解套：--waive-stop；撤销：--hold none',
    };
  }
  const raw = flags.hold;
  const hasDays = flags.days !== undefined;
  const hasWaive = flags['waive-stop'] !== undefined || flags.waiveStop !== undefined;
  const rawWaive = flags['waive-stop'] !== undefined ? flags['waive-stop'] : flags.waiveStop;
  // 只改时限 / 只声明等解套时不必重传 --hold：沿用已登记的性质
  if (!hasDays && !hasWaive && (!raw || raw === true)) {
    throw new Error('--hold 需要 短线 / 长线 / 底仓做T（撤销用 none）；只改时限用 --days，声明等解套用 --waive-stop');
  }
  const hold = raw === undefined || raw === true ? undefined : (String(raw) === 'none' ? null : String(raw));
  const waiveStop = rawWaive === undefined ? undefined : !(rawWaive === false || rawWaive === 'false' || rawWaive === 'no');
  const written = positionsStore.writePosition({
    home,
    member,
    code: String(code).replace(/\D/g, '').slice(-6),
    hold,
    note: flags.note && flags.note !== true ? String(flags.note) : undefined,
    timeLimitDays: hasDays ? Number(flags.days) : undefined,
    waiveStop,
  });
  return {
    app: APP,
    command: 'position',
    status: hold === null ? 'cleared' : 'saved',
    code: String(code).replace(/\D/g, '').slice(-6),
    hold: hold === undefined ? null : hold,
    timeLimitDays: hasDays ? Number(flags.days) : null,
    waiveStop: waiveStop === true,
    file: written.file,
    positions: Object.entries(written.positions).map(([c, row]) => ({ code: c, ...row })),
  };
}
/** 阶段 2.5：当日复盘——计划 vs 成交，四分类 + T+1 / 3 日结果。 */
async function reviewCmd({ home, member, tenant, flags = {}, deps = {} }) {
  const date = flags.date ? assertDate(String(flags.date), 'date') : localDate();
  return review.buildReview({
    home, member, tenant, date,
    save: flags.save === true || flags.save === 'true',
    deps,
  });
}

/** 阶段 2：工作日盘后提醒。只判断与提醒，不生成也不写任何预期。 */
async function remind({ home, member, tenant, flags = {}, deps = {}, now = new Date() }) {
  const date = flags.date ? assertDate(String(flags.date), 'date') : null;
  return reminder.buildReminder({
    home, member, tenant, date, now, deps,
    log: flags.log === true || flags.log === 'true',
  });
}

function draftFromFlags(flags) {  if (flags.draft) {
    if (flags.draft === true) throw new Error('--draft 需要一个 JSON 字符串');
    try {
      return JSON.parse(String(flags.draft));
    } catch (err) {
      throw new Error(`--draft 不是合法 JSON: ${err.message}`);
    }
  }
  return {
    id: typeof flags.id === 'string' ? flags.id : undefined,
    target: flags.target,
    setup: flags.setup,
    action: flags.action,
    why: flags.why,
    hold: flags.hold,
    expectation: flags.expectation,
    invalidation: flags.invalidation,
    confidence: flags.confidence,
    verifyAt: flags['verify-at'] !== undefined ? flags['verify-at'] : flags.verifyAt,
  };
}

async function run(ctx) {
  const { command } = ctx;
  if (command === 'record') {
    const date = ctx.flags.date ? String(ctx.flags.date) : localDate();
    return record({
      home: ctx.home,
      member: ctx.member,
      draft: draftFromFlags(ctx.flags || {}),
      date,
    });
  }
  if (command === 'verify') return verify(ctx);
  if (command === 'report') return report(ctx);
  if (command === 'month') return month(ctx);
  if (command === 'import') return importList({ home: ctx.home, member: ctx.member, flags: ctx.flags || {} });
  if (command === 'fills') return fillsCmd({ home: ctx.home, member: ctx.member, flags: ctx.flags || {} });
  if (command === 'review') return reviewCmd(ctx);
  if (command === 'position') return positionCmd({ home: ctx.home, member: ctx.member, flags: ctx.flags || {} });
  if (command === 'remind') return remind(ctx);
  return runPlaceholder({ command });
}

module.exports = {
  manifest,
  commands: ['record', 'verify', 'report', 'month', 'import', 'remind', 'fills', 'review', 'position'],
  results: RESULTS,
  attributions: ATTRIBUTIONS,
  setups: SETUPS,
  actions: ACTIONS,
  run,
  runPlaceholder,
  record,
  verify,
  report,
  month,
  importList,
  fillsCmd,
  positionCmd,
  reviewCmd,
  remind,
  normalizeDraft,
  checkExpectation,
  ledgerFile: ledger.ledgerPath,
  localDate,
};
