'use strict';

// 从外部清单单向导入「次日预期」。
//
// 定位（2026-12-26 调整）：这条链路原本是给 LisonEvf/dsh-stock-panel 写的。用户自己评估
// 那边的操作面板平时用得很少、没形成长期验证，因此**不再作为「明日计划」的主入口**。
// 现在它是通用导入：用户给什么格式就导什么（JSON 数组 / CSV / 从截图整理出来的行），
// ReviewSnapshot 只是兼容格式之一，不再围绕它设计新东西。
//
// 兼容格式（历史文件仍能导）：
//   { day, savedAt, expectations: [{ id, symbol:'SH603138', name, tags{themeDay,level,role},
//     state, scenario, auctionOK, failIf, reason }] }
// CSV 与截图是同一道闸门的另一种入口：CSV 走本文件定义的列，截图由模型读图后写成 resolve，
// 最终都必须经过这里同一套校验，再由 CLI 落盘。
//
// 硬规矩：
// 1. 外部清单一般不写「把握分」，导入**不能替用户编一个**，缺就让该条 blocked；
// 2. 外部给的剧本（scenario）常是「明日剧本」而不是「若…则…」条件句，缺条件句同样 blocked；
// 3. 类型标签一律「未标注」，不从 tags.role / state 反推（那是另一套语义）；
// 4. 导入是单向的：只读用户明确给出的那个文件，绝不去别处抓、也绝不回写来源。

const fs = require('node:fs');
const path = require('node:path');
const ledger = require('./ledger');
const { UNTAGGED_SETUP } = require('./taxonomy');

const SOURCE_PANEL = 'dsh-stock-panel';
const DEFAULT_SOURCE = SOURCE_PANEL;

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** 面板 symbol 形如 SH603138 / SZ000001 / BJ830799；我们只要 6 位代码。 */
function codeFromSymbol(symbol) {
  const m = String(symbol || '').match(/(\d{6})/);
  return m ? m[1] : null;
}

function targetFromItem(item) {
  const code = codeFromSymbol(item.symbol) || codeFromSymbol(item.target) || codeFromSymbol(item.name);
  const name = (item.name || '').trim();
  if (code && name) return `${name}（${code}）`;
  if (code) return code;
  if (name) return name;
  return String(item.target || '').trim();
}

function tagsNote(tags, state) {
  const parts = [];
  if (tags && typeof tags === 'object') {
    if (tags.themeDay) parts.push(`题材${tags.themeDay}`);
    if (tags.level) parts.push(`位置${tags.level}`);
    if (tags.role) parts.push(`梯队${tags.role}`);
  }
  if (state) parts.push(`状态${state}`);
  return parts.length ? `[面板标签: ${parts.join(' / ')}]` : '';
}

function composeNote(item) {
  const parts = [];
  if (item.reason) parts.push(`理由: ${String(item.reason).trim()}`);
  if (item.auctionOK) parts.push(`竞价条件: ${String(item.auctionOK).trim()}`);
  const tags = tagsNote(item.tags, item.state);
  if (tags) parts.push(tags);
  return parts.join('；');
}

/** CSV：宽容取列名，不认识就忽略；缺必填列会由校验层拦下。 */
function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) throw new Error('CSV 为空');
  const split = (line) => {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
      } else if (ch === ',' && !quoted) { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out.map((v) => v.trim());
  };
  const header = split(lines[0]).map((h) => h.toLowerCase());
  const pick = (row, names) => {
    for (const n of names) {
      const idx = header.indexOf(n);
      if (idx >= 0 && row[idx] !== undefined && row[idx] !== '') return row[idx];
    }
    return undefined;
  };
  const items = [];
  for (const line of lines.slice(1)) {
    const row = split(line);
    items.push({
      id: pick(row, ['id', '序号']),
      target: pick(row, ['target', '标的']),
      symbol: pick(row, ['symbol', '代码']),
      name: pick(row, ['name', '名称']),
      expectation: pick(row, ['expectation', '预期', 'scenario', '剧本']),
      invalidation: pick(row, ['invalidation', '失效条件', 'failif']),
      confidence: pick(row, ['confidence', '把握分']),
      setup: pick(row, ['setup', '类型']),
      verifyAt: pick(row, ['verifyat', 'verify_at', '验证时点']),
      note: pick(row, ['note', '备注', 'reason', '理由']),
    });
  }
  return { items, shape: 'csv' };
}

function readSource(file) {
  const abs = path.resolve(String(file));
  if (!fs.existsSync(abs)) throw new Error(`导入文件不存在: ${abs}`);
  const text = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
  const isJson = /\.json$/i.test(abs) || /^[[{]/.test(text.trim());
  if (!isJson) return { ...parseCsv(text), meta: { file: abs, kind: 'csv' } };

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON 解析失败（${path.basename(abs)}）: ${err.message}`);
  }
  if (Array.isArray(data)) return { items: data, shape: 'items', meta: { file: abs, kind: 'json' } };
  if (data && Array.isArray(data.expectations)) {
    return {
      items: data.expectations,
      shape: 'snapshot',
      meta: { file: abs, kind: 'json', day: data.day || null, savedAt: data.savedAt || null },
    };
  }
  throw new Error('无法识别的 JSON：既不是预期数组，也没有 expectations 字段（期望 dsh-stock-panel 的 ReviewSnapshot）');
}

function mapItem(item, index) {
  const sourceId = item.id ? String(item.id) : `#${index + 1}`;
  return {
    sourceId,
    index,
    target: targetFromItem(item),
    expectation: (item.expectation || item.scenario || '').trim(),
    invalidation: (item.invalidation || item.failIf || '').trim(),
    note: item.note || composeNote(item),
    confidence: item.confidence === undefined || item.confidence === '' ? null : Number(item.confidence),
    setup: (item.setup || '').trim() || UNTAGGED_SETUP,
    verifyAt: (item.verifyAt || item.verify_at || '').trim() || null,
  };
}

/**
 * 人工补齐文件：`{ "<sourceId>": { confidence, expectation, invalidation, setup, verifyAt, note } }`
 * 截图路线也是走这里——模型读图后只写这个文件，落盘仍由 CLI 完成。
 */
function applyResolve(rows, resolve) {
  if (!resolve) return rows;
  if (typeof resolve !== 'object' || Array.isArray(resolve)) {
    throw new Error('resolve 文件必须是对象：{ "<来源 id 或 #序号>": { ...覆盖字段 } }');
  }
  return rows.map((row) => {
    const override = resolve[row.sourceId] || resolve[`#${row.index + 1}`];
    if (!override) return row;
    const merged = { ...row };
    for (const key of ['target', 'expectation', 'invalidation', 'note', 'setup', 'verifyAt']) {
      if (override[key] !== undefined && override[key] !== null && String(override[key]).trim() !== '') {
        merged[key] = String(override[key]).trim();
      }
    }
    if (override.confidence !== undefined && override.confidence !== null && override.confidence !== '') {
      merged.confidence = Number(override.confidence);
    }
    merged.resolved = true;
    return merged;
  });
}

/** 用 record 同一套 normalizeDraft 校验，规则只有一份。 */
function evaluate(rows, { date }) {
  const { normalizeDraft } = require('./index');
  const ready = [];
  const blocked = [];
  for (const row of rows) {
    // 面板条目是「明日剧本」，验证时点缺省按记录日次日收盘，写入前在 dry-run 里显式可见
    const verifyAt = row.verifyAt || `${addDays(date, 1)} 收盘`;
    const draft = {
      target: row.target,
      setup: row.setup,
      expectation: row.expectation,
      invalidation: row.invalidation,
      confidence: row.confidence,
      verifyAt,
    };
    try {
      const normalized = normalizeDraft(draft, { date });
      ready.push({ ...row, draft: { ...normalized, verifyAt } });
    } catch (err) {
      blocked.push({ sourceId: row.sourceId, target: row.target, reason: err.message });
    }
  }
  return { ready, blocked };
}

/** 面板式 id 才算稳定身份；CSV 的 `#序号` 只是本文件里的位置，换个文件就变。 */
function isStableId(sourceId) {
  const s = String(sourceId || '');
  return s !== '' && !/^#\d+$/.test(s);
}

/** 内容指纹：标的一致 + 预期原文一致，就当成同一条预期，无论手写还是导入。 */
function fingerprint(row) {
  const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  // 标的按 6 位代码归一：台账里可能写「招商银行（600036）」，CSV 映射后只剩「600036」，
  // 同一个代码就是同一个标的，名称写法不同不该让判重失效。
  const code = codeFromSymbol(row.target);
  const target = code ? `code:${code}` : norm(row.target);
  return `fp:${target}|${norm(row.expectation)}`;
}

function rowKeys(row, source) {
  const keys = [];
  if (isStableId(row.sourceId)) keys.push(`id:${source}|${String(row.sourceId).trim()}`);
  keys.push(fingerprint(row));
  return keys;
}

/** 台账里已存在的条目能提供哪些身份：来源ID（仅导入条目）与内容指纹（手写条目也有指纹）。 */
function existingKeys(ledgerText, source) {
  const keys = new Set();
  if (!ledgerText) return keys;
  for (const entry of ledger.parseEntries(ledgerText.split(/\r?\n/))) {
    const fields = ledger.entryFields(entry);
    if (isStableId(fields.sourceId)) keys.add(`id:${fields.source || source}|${String(fields.sourceId).trim()}`);
    keys.add(fingerprint({ target: fields.target, expectation: fields.expectation }));
  }
  return keys;
}

function resolvePath(file) {
  if (!file) return null;
  const abs = path.resolve(String(file));
  if (!fs.existsSync(abs)) throw new Error(`resolve 文件不存在: ${abs}`);
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`resolve 文件不是合法 JSON: ${err.message}`);
  }
}

function buildImport({ home, member, date, from, resolve, confirm = false, source = DEFAULT_SOURCE }) {
  const { items, shape, meta } = readSource(from);
  if (items.length === 0) throw new Error('导入文件里没有任何条目');

  // 面板快照自带 day（复盘当天），作为默认记录日；显式 --date 优先
  const recordDate = date || meta.day || fmtDate(new Date());

  const rows = applyResolve(items.map(mapItem), resolvePath(resolve));
  const { ready, blocked } = evaluate(rows, { date: recordDate });

  // 幂等：同一天再导一次（面板重点了导出、或干跑后忘了自己已经确认过）不该把同一条预期
  // 记两遍——重复条目会直接灌水命中率的分母。判重看两样：面板条目 id，与「标的 + 预期原文」指纹。
  // 干跑也判重：要不要落盘、会跳过哪些，必须同一次输出里说清，不能等 --confirm 才知道。
  const before = ledger.readLedger(home, member, recordDate);
  const seen = existingKeys(before.text, source);
  const fresh = [];
  const skipped = [];
  const duplicateOf = new Map();
  for (const row of ready) {
    const hitKey = rowKeys(row, source).find((k) => seen.has(k));
    if (hitKey) {
      skipped.push({
        sourceId: row.sourceId,
        target: row.draft.target,
        reason: hitKey.startsWith('id:') ? 'id' : 'fingerprint',
      });
      duplicateOf.set(row.sourceId, hitKey.startsWith('id:') ? 'id' : 'fingerprint');
    } else {
      // 同一批文件里自己重复的两条，也只留第一条
      rowKeys(row, source).forEach((k) => seen.add(k));
      fresh.push(row);
    }
  }

  const base = {
    app: 'stock',
    command: 'import',
    source,
    shape,
    file: meta.file,
    recordDate,
    total: rows.length,
    readyCount: ready.length,
    freshCount: fresh.length,
    blocked,
    skipped,
    rows: rows.map((r) => ({
      sourceId: r.sourceId,
      target: r.target,
      setup: r.setup,
      confidence: r.confidence,
      verifyAt: r.verifyAt || `${addDays(recordDate, 1)} 收盘`,
      expectation: r.expectation,
      invalidation: r.invalidation,
      resolved: Boolean(r.resolved),
      duplicate: duplicateOf.get(r.sourceId) || null,
    })),
  };

  const skipNote = skipped.length
    ? `其中 ${skipped.length} 条本日台账里已有（按面板 id 或「标的+预期」判重），不会重复记`
    : '';

  if (!confirm) {
    return {
      ...base,
      status: 'dry-run',
      hint: `以上为待导入项（未落盘）。${skipNote ? `${skipNote}。` : ''}确认无误后加 --confirm；缺把握分/条件句的条目会进 blocked，需先补齐 resolve 文件`,
    };
  }

  if (ready.length === 0) throw new Error(`没有可导入条目：${blocked.length} 条待补齐（把握分 1–5、预期必须是「若…则…」条件句）`);

  const existing = ledger.countEntries(before.text);
  if (existing + fresh.length > ledger.ENTRY_LIMIT) {
    throw new Error(
      `导入会超当日上限：${recordDate} 已有 ${existing} 条，本次新增 ${fresh.length} 条（上限 ${ledger.ENTRY_LIMIT}），已整批拒绝`,
    );
  }

  // 全部都已导入过：这是正常的重跑，不是错误，返回幂等结果而不是抛异常
  if (fresh.length === 0) {
    return {
      ...base,
      status: 'imported',
      imported: [],
      ledgerFile: path.relative(home, ledger.ledgerPath(home, member, recordDate)).split(path.sep).join('/'),
      hint: `全部 ${skipped.length} 条本日台账里已有，本次没有新增（幂等重跑）`,
    };
  }

  const imported = [];
  for (const row of fresh) {
    const res = ledger.appendEntry({
      home,
      member,
      date: recordDate,
      entry: {
        ...row.draft,
        source,
        // 只有面板式 id 才写进台账；CSV 的 #序号 会误导下一次判重
        sourceId: isStableId(row.sourceId) ? String(row.sourceId).trim() : null,
      },
    });
    imported.push({ id: res.id, sourceId: row.sourceId, target: row.draft.target });
  }

  return {
    ...base,
    status: 'imported',
    recordDate,
    imported,
    ledgerFile: path.relative(home, ledger.ledgerPath(home, member, recordDate)).split(path.sep).join('/'),
    hint: [skipNote, skipped.length ? '新增部分已落盘' : ''].filter(Boolean).join('；'),
  };
}

module.exports = {
  SOURCE_PANEL,
  DEFAULT_SOURCE,
  readSource,
  parseCsv,
  mapItem,
  applyResolve,
  evaluate,
  buildImport,
  codeFromSymbol,
  addDays,
  isStableId,
  fingerprint,
};
