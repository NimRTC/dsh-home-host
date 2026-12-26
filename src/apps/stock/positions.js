'use strict';

// 「这一仓怎么处理」的登记表（持仓性质）。
//
// 为什么单独一张表，而不是挂在台账条目上：
// - 台账一条目 = 某天对某只票的一个判断（带把握分、验证时点）。持仓性质不是判断，
//   它跟着「这一仓」走、跨日存在，改主意时应当覆盖而不是新增一条。
// - 早期把持仓性质放在计划条目上，后果是：某天没写计划，这一仓就没有持仓性质，
//   止损线算不出来。而止损是每天都要看的。
// 落盘口径不变：只由 CLI（stock position）写，插件壳不碰文件。
const fs = require('node:fs');
const path = require('node:path');
const { resolveMemberPath } = require('../../tenant');
const { writeJsonAtomic } = require('../../util');
const { HOLD_KINDS } = require('./taxonomy');

const APP = 'stock';
const FILE = 'positions.json';

function filePath(home, member) {
  return resolveMemberPath(home, member, APP, FILE);
}

/** 读全部持仓登记：Map<6位代码, { hold, note, updatedAt }>。文件不存在就是空表。 */
function readPositions(home, member) {
  const file = filePath(home, member);
  const map = new Map();
  if (!fs.existsSync(file)) return map;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${FILE} 不是合法 JSON（${err.message}）：先手工修好，不要当空表继续算`);
  }
  for (const [code, row] of Object.entries(data.positions || {})) {
    if (row && HOLD_KINDS.includes(row.hold)) map.set(code, row);
  }
  return map;
}

/**
 * 登记 / 改一只票的持仓性质。hold 传 null 表示撤销登记（整条清掉）。
 *
 * 三个字段都可以单独改，没传的沿用原值：
 * - hold：短线 / 长线 / 底仓做T
 * - timeLimitDays：这一仓的时限（短线默认 10 个交易日，个别票可以更短，比如 ETF 只给 3 天）
 * - waiveStop：本人已明确「不止损、等解套」。这不是把规则改掉，是承认这仓主动放弃了
 *   止损侧的下限，复盘照报位置，但行内标出来、不再当成新触发重复计数。
 */
function writePosition({ home, member, code, hold, note, timeLimitDays, waiveStop }) {
  if (!/^\d{6}$/.test(String(code || ''))) throw new Error(`代码要是 6 位数字，收到「${code}」`);
  if (hold !== null && hold !== undefined && !HOLD_KINDS.includes(hold)) {
    throw new Error(`持仓性质必须是 ${HOLD_KINDS.join(' / ')}，收到「${hold}」`);
  }
  if (timeLimitDays !== undefined && timeLimitDays !== null) {
    const n = Number(timeLimitDays);
    if (!Number.isInteger(n) || n < 1 || n > 60) throw new Error(`时限要是 1~60 之间的整数交易日，收到「${timeLimitDays}」`);
  }
  const file = filePath(home, member);
  let data = { positions: {} };
  if (fs.existsSync(file)) {
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`${FILE} 不是合法 JSON（${err.message}）：先手工修好再改，别让程序覆盖掉`);
    }
    data.positions = data.positions || {};
  }
  const now = new Date().toISOString();
  if (hold === null) {
    delete data.positions[code];
  } else {
    const prev = data.positions[code] || {};
    const next = { ...prev };
    if (hold !== undefined) next.hold = hold;
    if (!HOLD_KINDS.includes(next.hold)) {
      throw new Error(`这一仓还没登记过持仓性质：先传 --hold 短线 / 长线 / 底仓做T`);
    }
    if (note !== undefined) next.note = note;
    if (note === undefined && prev.note === undefined) next.note = null;
    if (timeLimitDays === null) delete next.timeLimitDays;
    else if (timeLimitDays !== undefined) next.timeLimitDays = Number(timeLimitDays);
    if (waiveStop === false) delete next.waiveStop;
    else if (waiveStop === true) next.waiveStop = true;
    next.updatedAt = now;
    data.positions[code] = next;
  }
  data.updatedAt = now;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, data);
  return { file: path.relative(home, file).split(path.sep).join('/'), positions: data.positions };
}

module.exports = { readPositions, writePosition, FILE };
