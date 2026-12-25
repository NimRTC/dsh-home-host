'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveMemberPath } = require('../tenant');

const APP = 'stock';
const ENTRY_LIMIT = 5;

const manifest = {
  app: APP,
  schemaVersion: 1,
  capabilities: {
    // Provider whitelist, not a single implementation. The kernel only checks
    // that the app stays inside this list; picking a provider is an app detail.
    dataSources: ['tencent', 'eastmoney', 'akshare'],
    network: ['public-quotes'],
    commands: ['record', 'verify', 'report'],
  },
  contextProviders: {
    record: ['draft'],
    verify: ['statement', 'invalidation', 'check'],
    report: ['stats'],
  },
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ENTRY_ID_RE = /^EXP-\d{4}-\d{2}-\d{2}-\d{2}$/;
const CONDITION_RE = /(若|如果|一旦|假如|倘若|除非|当)/;
const CONSEQUENT_RE = /(则|就|即可|才算|才可|可看|便可)/;
const UNCONDITIONAL_RE = /(看好|看空|有望|必涨|必跌|稳赚|肯定涨|肯定跌)/;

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
  return { target, expectation, invalidation, confidence, verifyAt };
}

function ledgerFile(home, member, date) {
  return resolveMemberPath(home, member, APP, 'ledger', `${date}.md`);
}

function countEntries(text) {
  return (text.match(/^### EXP-/gm) || []).length;
}

function renderEntry(entry) {
  return [
    `### ${entry.id}`,
    `- 标的: ${entry.target}`,
    `- 预期: ${entry.expectation}`,
    `- 失效条件: ${entry.invalidation}`,
    `- 把握分: ${entry.confidence}/5`,
    `- 验证时点: ${entry.verifyAt}`,
    '- 验证结果: （回填）',
    '- 归因: （回填单选）',
    '- 备注: （回填追加，不改上文）',
    '',
    '',
  ].join('\n');
}

/**
 * F1: append one entry to data/<member>/stock/ledger/YYYY-MM-DD.md.
 * Immutability is enforced here, not by git: an entry id can be written once.
 */
function record({ home, member, draft = {}, date = localDate(), now = new Date() }) {
  assertDate(date, 'date');
  const entry = normalizeDraft(draft, { date });
  const file = ledgerFile(home, member, date);
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const count = countEntries(existing);

  if (count >= ENTRY_LIMIT) {
    throw new Error(`当日台账已达上限 ${ENTRY_LIMIT} 条：请合并或取舍后再记（${date}.md）`);
  }

  const id = draft.id ? String(draft.id) : `EXP-${date}-${pad(count + 1)}`;
  if (!ENTRY_ID_RE.test(id)) throw new Error(`invalid entry id "${id}": expected EXP-YYYY-MM-DD-NN`);
  if (!id.startsWith(`EXP-${date}-`)) throw new Error(`entry id "${id}" does not match record date ${date}`);
  if (existing.includes(`### ${id}`)) throw new Error(`duplicate entry id "${id}"：预期区落盘后不可改写`);

  const header = `# 复盘台账 ${date}\n\n`
    + '> 预期区落盘即冻结，不可改写；回填只追加「验证结果 / 归因 / 备注」。\n\n';
  const body = (existing ? '\n' : header) + renderEntry({ ...entry, id });

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, body, 'utf8');

  return {
    app: APP,
    command: 'record',
    status: 'recorded',
    id,
    date,
    file: path.relative(home, file).split(path.sep).join('/'),
    entries: count + 1,
    remaining: ENTRY_LIMIT - (count + 1),
    recordedAt: now.toISOString(),
  };
}

async function runPlaceholder({ command }) {
  return { app: APP, command, status: 'skeleton-placeholder' };
}

function draftFromFlags(flags) {
  if (flags.draft) {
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
  return runPlaceholder({ command });
}

module.exports = {
  manifest,
  commands: ['record', 'verify', 'report'],
  run,
  runPlaceholder,
  record,
  normalizeDraft,
  ledgerFile,
  localDate,
};
