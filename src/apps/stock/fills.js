'use strict';

// 登记「实际成交」。
//
// 只做一件事：把用户给的成交明细（从券商 App 整理出的行 / CSV / JSON）变成
// <member>/stock/fills/YYYY-MM-DD.json。它不判断对错、不评价好坏——那是 review 的事。
//
// 硬规矩：
// 1. 只读用户明确给出的那个文件，绝不去券商客户端、别的项目目录或浏览器存储里抓；
// 2. 0 价或 0 量的行一律丢弃：券商成交列表里同一条委托常常跟着一行 `0.000 / 0`，
//    留着会把笔数与金额算成两倍（2026-12-26 在本人国泰海通明细里真实见过）；
// 3. 判重键是 (date, time, symbol, side, price, qty)：同一份明细导两次是幂等的；
// 4. 有一行校验不过就整批拒绝：宁可一条不落，也不要半对半错地记账。

const fs = require('node:fs');
const path = require('node:path');
const { resolveMemberPath } = require('../../tenant');
const { writeJsonAtomic } = require('../../util');

const APP = 'stock';
const FILLS_DIR = 'fills';

const BUY_WORDS = ['买入', '加仓', 'buy', 'b', '融资买入', '担保品买入', '证券买入', '普通买入', '买券'];
const SELL_WORDS = ['卖出', '减仓', '清仓', 'sell', 's', '卖券还款', '担保品卖出', '证券卖出', '普通卖出'];

// 列名宽容：券商导出的表头五花八门，认识哪个取哪个，都不认识就由校验层拦下。
const COLUMNS = {
  date: ['date', '日期', '成交日期', '交易日期'],
  time: ['time', '时间', '成交时间', '委托时间'],
  symbol: ['symbol', 'code', '代码', '证券代码', '股票代码'],
  name: ['name', '名称', '证券名称', '股票名称'],
  side: ['side', '买卖', '方向', '操作', '买卖标志', '交易类别', '业务名称'],
  price: ['price', '成交价', '成交价格', '价格', '成交均价'],
  qty: ['qty', 'quantity', '数量', '成交数量', '成交量'],
  amount: ['amount', '金额', '成交金额'],
  tag: ['tag', '摘要', '备注', '说明'],
};

function pad(n) {
  return String(n).padStart(2, '0');
}

function fillsPath(home, member, date) {
  return resolveMemberPath(home, member, APP, FILLS_DIR, `${date}.json`);
}

function normalizeSide(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (BUY_WORDS.some((w) => raw === w.toLowerCase())) return 'buy';
  if (SELL_WORDS.some((w) => raw === w.toLowerCase())) return 'sell';
  // 「融资买入」「担保品卖出」这类带前缀的业务名：包含即可，但必须只命中一边
  const buy = BUY_WORDS.some((w) => w.length > 1 && raw.includes(w.toLowerCase()));
  const sell = SELL_WORDS.some((w) => w.length > 1 && raw.includes(w.toLowerCase()));
  if (buy && !sell) return 'buy';
  if (sell && !buy) return 'sell';
  return null;
}

function numeric(value) {
  const s = String(value ?? '').replace(/[,，¥\s]/g, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function normalizeDate(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

function normalizeTime(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const m = raw.match(/^(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?$/);
  if (!m) return null;
  return `${pad(m[1])}:${m[2]}:${m[3] || '00'}`;
}

function splitLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
    } else if ((ch === ',' || ch === '\t') && !quoted) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('CSV 至少要有表头 + 一行成交');
  const header = splitLine(lines[0]).map((h) => h.toLowerCase());
  const pick = (row, key) => {
    for (const name of COLUMNS[key]) {
      const idx = header.indexOf(name.toLowerCase());
      if (idx >= 0 && row[idx] !== undefined && row[idx] !== '') return row[idx];
    }
    return undefined;
  };
  return lines.slice(1).map((line) => {
    const row = splitLine(line);
    return {
      date: pick(row, 'date'),
      time: pick(row, 'time'),
      symbol: pick(row, 'symbol'),
      name: pick(row, 'name'),
      side: pick(row, 'side'),
      price: pick(row, 'price'),
      qty: pick(row, 'qty'),
      amount: pick(row, 'amount'),
      tag: pick(row, 'tag'),
    };
  });
}

function readSource(file) {
  const abs = path.resolve(String(file));
  if (!fs.existsSync(abs)) throw new Error(`成交文件不存在: ${abs}`);
  const text = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
  const isJson = /\.json$/i.test(abs) || /^[[{]/.test(text.trim());
  if (!isJson) return { rawRows: parseCsv(text), meta: { file: abs, kind: 'csv' }, declaredDate: null, sources: [] };

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON 解析失败（${path.basename(abs)}）: ${err.message}`);
  }
  if (Array.isArray(data)) {
    return { rawRows: data, meta: { file: abs, kind: 'json' }, declaredDate: null, sources: [] };
  }
  if (data && Array.isArray(data.rows)) {
    return {
      rawRows: data.rows,
      meta: { file: abs, kind: 'json', date: data.date || null },
      declaredDate: data.date || null,
      sources: Array.isArray(data.sources) ? data.sources : (data.source ? [data.source] : []),
    };
  }
  throw new Error('无法识别的 JSON：需要 { date, rows: [...] } 或成交行数组');
}

/** 一行 → 规整成交，或明确的拒绝理由。 */
function normalizeRow(raw, index) {
  const symbolMatch = String(raw.symbol ?? raw.code ?? raw.target ?? '').match(/(\d{6})/);
  const symbol = symbolMatch ? symbolMatch[1] : null;
  const side = normalizeSide(raw.side ?? raw.direction);
  const time = normalizeTime(raw.time);
  const rowDate = normalizeDate(raw.date ?? raw.tradeDate);
  const price = numeric(raw.price);
  const qty = numeric(raw.qty ?? raw.quantity);
  const amountRaw = numeric(raw.amount);

  // 0 价 0 量是券商列表里的重复行，丢弃而不是报错：它本来就不是一笔成交。
  if (price === 0 || qty === 0) {
    return {
      dropped: {
        index: index + 1,
        time: time || String(raw.time ?? '').trim() || null,
        symbol,
        side,
        price: price === null ? null : price,
        qty: qty === null ? null : qty,
        reason: 'zero-price-or-qty',
      },
    };
  }

  const problems = [];
  if (!symbol) problems.push('无 6 位代码');
  if (!side) problems.push(`买卖方向认不出（「${raw.side ?? raw.direction ?? ''}」）`);
  if (price === null || price <= 0) problems.push('成交价缺失或非正数');
  if (qty === null || qty <= 0) problems.push('数量缺失或非正数');
  if (!time) problems.push(`成交时间认不出（「${raw.time ?? ''}」）`);
  if (problems.length) return { invalid: { index: index + 1, symbol, reason: problems.join('；') } };

  return {
    row: {
      date: rowDate,
      time,
      symbol,
      name: String(raw.name ?? '').trim() || null,
      side,
      price,
      qty,
      amount: amountRaw === null ? Number((price * qty).toFixed(2)) : amountRaw,
      tag: String(raw.tag ?? raw.type ?? '').trim() || null,
    },
  };
}

function rowKey(date, row) {
  return [date, row.time, row.symbol, row.side, row.price, row.qty].join('|');
}

function readFills(home, member, date) {
  const file = fillsPath(home, member, date);
  if (!fs.existsSync(file)) return { file, data: null };
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return { file, data: null };
  return { file, data: JSON.parse(raw) };
}

/**
 * 全部交易日的成交，按日期升序拼成一条流。
 * 持仓要从「这一仓什么时候建的」算起，单看某一天看不出天数与成本。
 */
function readAllFills(home, member) {
  const dir = resolveMemberPath(home, member, APP, FILLS_DIR);
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8').trim();
    if (!raw) continue;
    const data = JSON.parse(raw);
    for (const r of Array.isArray(data.rows) ? data.rows : []) rows.push({ ...r, date: r.date || name.slice(0, 10) });
  }
  return rows.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
}

/**
 * 解析 + 校验 + 判重。干跑与落盘走同一份结果，不允许「干跑说 3 笔、落盘变 4 笔」。
 */
function buildFills({ home, member, date, from, confirm = false, source = null }) {
  const { rawRows, meta, declaredDate, sources } = readSource(from);
  if (rawRows.length === 0) throw new Error('成交文件里没有任何行');

  // 先规整行：0 价 0 量丢弃；不合规的收集起来整批拒绝（宁可一条不落）
  const candidates = [];
  const dropped = [];
  const invalid = [];
  rawRows.forEach((raw, i) => {
    const res = normalizeRow(raw, i);
    if (res.invalid) { invalid.push(res.invalid); return; }
    if (res.dropped) { dropped.push(res.dropped); return; }
    candidates.push(res.row);
  });
  if (invalid.length) {
    const detail = invalid.slice(0, 5).map((r) => `第 ${r.index} 行：${r.reason}`).join('；');
    throw new Error(`成交明细有 ${invalid.length} 行不合规，整批拒绝（${detail}${invalid.length > 5 ? ' …' : ''}）`);
  }

  // 日期：--date > 文件顶层 date > 行内「成交日期」列（必须全为同一天）
  let fillDate = date || declaredDate;
  if (!fillDate) {
    const rowDates = Array.from(new Set(candidates.map((r) => r.date).filter(Boolean))).sort();
    if (rowDates.length === 1) fillDate = rowDates[0];
    else if (rowDates.length > 1) {
      throw new Error(`明细跨了 ${rowDates.length} 个日期（${rowDates.join(' / ')}）：一次只登记一天，请拆文件或用 --date 指定`);
    } else {
      throw new Error('成交日期未知：文件里没有 date 列，请加 --date YYYY-MM-DD');
    }
  }
  return buildWith({ home, member, date: fillDate, confirm, source, rawRows, meta, sources, candidates, dropped });
}

/** 拿到确定的日期之后，才做判重与落盘。 */
function buildWith({ home, member, date: fillDate, confirm, source, rawRows, meta, sources, candidates, dropped }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fillDate)) throw new Error(`invalid date "${fillDate}": expected YYYY-MM-DD`);

  const rows = [];
  const seen = new Set();
  for (const row of candidates) {
    const key = rowKey(fillDate, row);
    if (seen.has(key)) {
      dropped.push({ ...row, reason: 'duplicate-in-file' });
      continue;
    }
    seen.add(key);
    rows.push(row);
  }

  const before = readFills(home, member, fillDate);
  const existingRows = before.data && Array.isArray(before.data.rows) ? before.data.rows : [];
  const existingKeys = new Set(existingRows.map((r) => rowKey(fillDate, r)));
  const fresh = [];
  const skipped = [];
  for (const row of rows) {
    if (existingKeys.has(rowKey(fillDate, row))) skipped.push(row);
    else fresh.push(row);
  }

  const base = {
    app: APP,
    command: 'fills',
    date: fillDate,
    from: meta.file,
    shape: meta.kind,
    total: rawRows.length,
    validCount: rows.length,
    freshCount: fresh.length,
    droppedCount: dropped.length,
    skippedCount: skipped.length,
    dropped,
    skipped,
    rows: fresh,
  };

  if (!confirm) {
    return {
      ...base,
      status: 'dry-run',
      hint: `以上为待登记成交（未落盘）：新增 ${fresh.length} 笔，已有跳过 ${skipped.length} 笔，`
        + `丢弃 ${dropped.length} 行（0 价/0 量或文件内重复）。确认加 --confirm`,
    };
  }

  if (fresh.length === 0) {
    return {
      ...base,
      status: 'recorded',
      imported: [],
      file: path.relative(home, before.file).split(path.sep).join('/'),
      hint: `全部 ${skipped.length} 笔本日已登记，本次没有新增（幂等重跑）`,
    };
  }

  const merged = existingRows.concat(fresh);
  const sourceList = Array.from(new Set([...(before.data?.sources || []), ...sources, source].filter(Boolean)));
  writeJsonAtomic(before.file, {
    date: fillDate,
    sources: sourceList,
    updatedAt: new Date().toISOString(),
    rows: merged,
  });

  return {
    ...base,
    status: 'recorded',
    imported: fresh,
    totalRows: merged.length,
    file: path.relative(home, before.file).split(path.sep).join('/'),
    hint: `已登记 ${fresh.length} 笔，本日累计 ${merged.length} 笔`,
  };
}

/**
 * 一段文本（例如模型读截图后整理出的行）直接走同一道闸门，不落中间文件。
 */
function parseText(text, { kind = 'csv' } = {}) {
  const body = String(text || '').replace(/^\uFEFF/, '');
  if (kind === 'json' || /^[[{]/.test(body.trim())) {
    const data = JSON.parse(body);
    return Array.isArray(data) ? data : (data.rows || []);
  }
  return parseCsv(body);
}

module.exports = {
  APP,
  BUY_WORDS,
  SELL_WORDS,
  fillsPath,
  readFills,
  readAllFills,
  buildFills,
  normalizeSide,
  normalizeRow,
  normalizeTime,
  numeric,
  rowKey,
  parseCsv,
  parseText,
  readSource,
};
