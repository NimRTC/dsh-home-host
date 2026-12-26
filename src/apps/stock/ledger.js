'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveMemberPath } = require('../../tenant');
const { writeAtomic } = require('../../util');
const { UNTAGGED_SETUP, ACTIONS, HOLD_KINDS } = require('./taxonomy');

const APP = 'stock';
const ENTRY_LIMIT = 5;

const PLACEHOLDER_RESULT = '（回填）';
const PLACEHOLDER_ATTR = '（回填单选）';
const PLACEHOLDER_NOTE = '（回填追加，不改上文）';

const ENTRY_ID_RE = /^EXP-\d{4}-\d{2}-\d{2}-\d{2}$/;

function pad(n) {
  return String(n).padStart(2, '0');
}

function ledgerPath(home, member, date) {
  return resolveMemberPath(home, member, APP, 'ledger', `${date}.md`);
}

function readLedger(home, member, date) {
  const file = ledgerPath(home, member, date);
  if (!fs.existsSync(file)) return { file, text: '', lines: [] };
  const text = fs.readFileSync(file, 'utf8');
  return { file, text, lines: text.split(/\r?\n/) };
}

function countEntries(text) {
  return (text.match(/^### EXP-/gm) || []).length;
}

/** Split the ledger into entries: header line + its field lines. */
function parseEntries(lines) {
  const entries = [];
  let cur = null;
  lines.forEach((line, i) => {
    if (line.startsWith('### EXP-')) {
      cur = { id: line.slice(4).trim(), head: i, body: [] };
      entries.push(cur);
    } else if (cur) {
      cur.body.push({ i, line });
    }
  });
  return entries;
}

function fieldIndex(entry, prefix) {
  return entry.body.find((b) => b.line.startsWith(prefix)) || null;
}

function readField(entry, prefix) {
  const hit = fieldIndex(entry, prefix);
  return hit ? hit.line.slice(prefix.length).trim() : null;
}

function findEntry(lines, id) {
  return parseEntries(lines).find((e) => e.id === id) || null;
}

function pendingEntries(lines) {
  return parseEntries(lines).filter((e) => {
    const result = readField(e, '- 验证结果:');
    return result !== null && result.includes(PLACEHOLDER_RESULT);
  });
}

function renderEntry(entry) {
  const lines = [
    `### ${entry.id}`,
    `- 标的: ${entry.target}`,
    `- 类型: ${entry.setup || UNTAGGED_SETUP}`,
  ];
  // 只有外部导入的条目才写来源行：这条预期不是本人手写，读账本的人有权知道。
  // 来源ID 是面板侧的条目 id，用来让「同一天再导一次」可判重（幂等），不是给人看的。
  if (entry.source) lines.push(`- 来源: ${entry.source}`);
  if (entry.sourceId) lines.push(`- 来源ID: ${entry.sourceId}`);
  // 动作行是可选的：老账本没有这行照旧能读，只是复盘时判不了「该不该做」。
  if (entry.action) lines.push(`- 动作: ${entry.action}`);
  // 选票理由：为什么是这一只。一句话，用来在复盘时还原当时的想法。
  if (entry.why) lines.push(`- 选票理由: ${entry.why}`);
  // 持仓性质：这笔仓打算怎么处理（短线止损 / 长线补仓 / 底仓做T），决定「跌了怎么办」。
  if (entry.hold) lines.push(`- 持仓性质: ${entry.hold}`);
  lines.push(
    `- 预期: ${entry.expectation}`,
    `- 失效条件: ${entry.invalidation}`,
    `- 把握分: ${entry.confidence}/5`,
    `- 验证时点: ${entry.verifyAt}`,
    `- 验证结果: ${PLACEHOLDER_RESULT}`,
    `- 归因: ${PLACEHOLDER_ATTR}`,
    `- 备注: ${PLACEHOLDER_NOTE}`,
    '',
    '',
  );
  return lines.join('\n');
}

function entryFields(entry) {
  const get = (prefix) => {
    const hit = entry.body.find((b) => b.line.startsWith(prefix));
    return hit ? hit.line.slice(prefix.length).trim() : null;
  };
  const confidence = Number(String(get('- 把握分:') || '').split('/')[0]);
  const result = get('- 验证结果:');
  const actionRaw = get('- 动作:');
  const holdRaw = get('- 持仓性质:');
  return {
    target: get('- 标的:'),
    setup: get('- 类型:') || UNTAGGED_SETUP,
    // 只认六个法定值：台账被人手改成别的词时不猜、不套用，按「未写动作」处理
    action: ACTIONS.includes(actionRaw) ? actionRaw : null,
    actionRaw,
    why: get('- 选票理由:'),
    hold: HOLD_KINDS.includes(holdRaw) ? holdRaw : null,
    holdRaw,
    source: get('- 来源:'),
    sourceId: get('- 来源ID:'),
    expectation: get('- 预期:'),
    invalidation: get('- 失效条件:'),
    confidence: Number.isInteger(confidence) ? confidence : null,
    verifyAt: get('- 验证时点:'),
    verifyDate: (String(get('- 验证时点:')).match(/\d{4}-\d{2}-\d{2}/) || [])[0] || null,
    result,
    pending: result !== null && result.includes(PLACEHOLDER_RESULT),
    attribution: get('- 归因:'),
    note: get('- 备注:'),
  };
}

function datesBetween(from, to) {
  const out = [];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  for (let d = start; d <= end; d = new Date(d.getTime() + 86400000)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** All entries recorded inside [from, to], oldest first. */
function readRange(home, member, from, to) {
  const out = [];
  for (const date of datesBetween(from, to)) {
    const { lines, text } = readLedger(home, member, date);
    if (!text) continue;
    for (const entry of parseEntries(lines)) {
      out.push({ date, id: entry.id, ...entryFields(entry) });
    }
  }
  return out;
}

/**
 * Append one expected entry. The expectation block is frozen once written:
 * an id can be created exactly once, and the daily cap is 5.
 */
function appendEntry({ home, member, date, entry }) {
  const { file, text } = readLedger(home, member, date);
  const count = countEntries(text);
  if (count >= ENTRY_LIMIT) {
    throw new Error(`当日台账已达上限 ${ENTRY_LIMIT} 条：请合并或取舍后再记（${date}.md）`);
  }

  const id = entry.id ? String(entry.id) : `EXP-${date}-${pad(count + 1)}`;
  if (!ENTRY_ID_RE.test(id)) throw new Error(`invalid entry id "${id}": expected EXP-YYYY-MM-DD-NN`);
  if (!id.startsWith(`EXP-${date}-`)) throw new Error(`entry id "${id}" does not match record date ${date}`);
  if (text.includes(`### ${id}`)) throw new Error(`duplicate entry id "${id}"：预期区落盘后不可改写`);

  const header = `# 复盘台账 ${date}\n\n`
    + '> 预期区落盘即冻结，不可改写；回填只追加「验证结果 / 归因 / 备注」。\n\n';
  const body = (text ? '\n' : header) + renderEntry({ ...entry, id });

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, body, 'utf8');

  return {
    id,
    count: count + 1,
    remaining: ENTRY_LIMIT - (count + 1),
    file: path.relative(home, file).split(path.sep).join('/'),
  };
}

/**
 * F3 backfill: rewrite ONLY the three backfill lines of one entry.
 * The expectation block is byte-identical before and after; a second
 * backfill of the same entry is refused.
 */
function fillVerify({ home, member, date, id, result, attribution, note }) {
  const { file, lines, text } = readLedger(home, member, date);
  if (!text) throw new Error(`ledger not found: ${date}.md`);
  const entry = findEntry(lines, id);
  if (!entry) throw new Error(`entry "${id}" not found in ${date}.md`);

  const resIdx = fieldIndex(entry, '- 验证结果:');
  const attrIdx = fieldIndex(entry, '- 归因:');
  const noteIdx = fieldIndex(entry, '- 备注:');
  if (!resIdx || !attrIdx || !noteIdx) throw new Error(`entry "${id}" is missing backfill fields`);

  const before = readField(entry, '- 验证结果:');
  if (!before.includes(PLACEHOLDER_RESULT)) {
    throw new Error(`entry "${id}" 已回填（${before}）：结果与预期区均不可改写`);
  }

  lines[resIdx.i] = `- 验证结果: ${result}`;
  lines[attrIdx.i] = `- 归因: ${attribution || '-'}`;
  lines[noteIdx.i] = `- 备注: ${note || '（无）'}`;
  writeAtomic(file, lines.join('\n'));

  return {
    id,
    date,
    result,
    attribution: attribution || null,
    file: path.relative(home, file).split(path.sep).join('/'),
  };
}

module.exports = {
  APP,
  ENTRY_LIMIT,
  PLACEHOLDER_RESULT,
  UNTAGGED_SETUP,
  ACTIONS,
  ledgerPath,
  readLedger,
  parseEntries,
  findEntry,
  pendingEntries,
  countEntries,
  appendEntry,
  fillVerify,
  renderEntry,
  entryFields,
  datesBetween,
  readRange,
};
