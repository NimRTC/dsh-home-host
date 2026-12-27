'use strict';

/**
 * 成交审计：把一段时间里每一笔真实成交，对到它所在时点的 L2 逐笔上，
 * 看这笔是「顺着主动资金走」还是「逆着主动资金走」，再汇总比例。
 *
 * 只出事实读数，不判买卖好坏；没有 L2 记录的票（未订阅的 ETF 等）单列，
 * 不混进比例里，避免把「查不到」算成「做错了」。
 *
 * 用法（先按 docs/06-trade-review.md 5b 配好 L2PG_* 或 _secrets/l2pg.json）：
 *   node scripts/l2-fills-audit.js --home D:\dsh-data --member runshine \
 *        --from 2026-12-21 --to 2026-12-25
 *   可选：--pad 5（前后各几分钟，默认 5） --big 500000 --json
 *
 * 时间口径：成交时刻由券商回报给出（精确到秒），这里按「成交前 pad 分钟」与
 * 「成交后 pad 分钟」两个窗口各算一次主动净额；成交价与后窗口 VWAP 的差
 * 记为瞬间滑点，正=买贵/卖高，负=买便宜/卖亏。
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  loadConfig, runSql, findPsql, daySql, money, signedMoney, qty, int, posInRange, assertDate, assertClock,
} = require('./l2-evidence.js');

const NET_EXPR = `case when direction = 'buy' then amount when direction = 'sell' then -amount else 0 end`;
const NEUTRAL_RATIO = 0.05; // 净额绝对值不到该窗口成交额的 5% 视为「几乎持平」

function fillSql({ date, symbol, at, pad }) {
  return `with t as (
  select tick_time::time as ts, price, volume, amount, direction
  from level2_ticks where trading_date = '${assertDate(date)}' and symbol = '${symbol}'
)
select json_build_object(
  'pre', (select json_build_object(
      'n', count(*), 'amt', coalesce(sum(amount), 0),
      'net', coalesce(sum(${NET_EXPR}), 0),
      'vwap', round(coalesce(sum(amount), 0)::numeric / nullif(sum(volume), 0), 4)
    ) from t where ts >= '${assertClock(at)}'::time - interval '${pad} minutes' and ts < '${assertClock(at)}'::time),
  'post', (select json_build_object(
      'n', count(*), 'amt', coalesce(sum(amount), 0),
      'net', coalesce(sum(${NET_EXPR}), 0),
      'vwap', round(coalesce(sum(amount), 0)::numeric / nullif(sum(volume), 0), 4)
    ) from t where ts >= '${assertClock(at)}'::time and ts < '${assertClock(at)}'::time + interval '${pad} minutes')
);`;
}

/**
 * 顺/逆判定：买入看「成交前主动净额」，卖出反向看。
 * 返回 flow: 'with' | 'against' | 'flat'，net/amt 原样带回便于解释。
 */
function judgeFlow({ side, net, amt, ratio = NEUTRAL_RATIO }) {
  const n = Number(net || 0);
  const a = Math.abs(Number(amt || 0));
  if (!a) return { flow: 'nodata', thr: 0 };
  const thr = a * ratio;
  if (Math.abs(n) <= thr) return { flow: 'flat', thr };
  const selling = side === 'sell';
  // 买：净流入=顺着买；卖：净流出=顺着卖
  const with_ = selling ? n < 0 : n > 0;
  return { flow: with_ ? 'with' : 'against', thr };
}

function sideLabel(side) {
  if (side === 'buy') return '买';
  if (side === 'sell') return '卖';
  return side;
}

function flowLabel(flow) {
  return { with: '顺', against: '逆', flat: '平', nodata: '—' }[flow] || '—';
}

function loadFills({ home, member, from, to }) {
  const dir = path.join(home, member, 'stock', 'fills');
  if (!fs.existsSync(dir)) throw new Error(`没有成交目录：${dir}`);
  const rows = [];
  for (const name of fs.readdirSync(dir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue;
    const date = name.slice(0, 10);
    if (date < from || date > to) continue;
    const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    for (const r of j.rows || []) {
      // 0 价 0 量的回报行是券商重复推送，跳过（与 fills 导入同口径）
      if (!(Number(r.price) > 0) || !(Number(r.qty) > 0)) continue;
      rows.push({ ...r, date: r.date || date });
    }
  }
  rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  return rows;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function shortName(name) {
  const s = String(name || '');
  return s.length > 4 ? `${s.slice(0, 4)}` : s;
}

function pctText(v) {
  if (v === null || v === undefined) return '—';
  const n = Number(v) * 100;
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function audit({ fills, conn, pad, big, log }) {
  const dayCache = new Map();
  const audited = [];
  const uncovered = [];

  for (const f of fills) {
    const key = `${f.date}|${f.symbol}`;
    if (!dayCache.has(key)) {
      dayCache.set(key, runSql(daySql({ date: f.date, symbol: f.symbol, big }), conn));
    }
    const day = dayCache.get(key);
    if (!day || !Number(day.ticks)) {
      uncovered.push(f);
      if (log) log(`  · ${f.date} ${f.symbol} ${shortName(f.name)} 无 L2 记录，跳过`);
      continue;
    }
    const w = runSql(fillSql({ date: f.date, symbol: f.symbol, at: f.time, pad }), conn);
    const j = judgeFlow({ side: f.side, net: w.pre.net, amt: w.pre.amt });
    const postNet = Number(w.post.net || 0);
    const postVwap = Number(w.post.vwap || 0);
    const slip = postVwap ? (Number(f.price) - postVwap) / postVwap : null;
    // 买完还在净流出 = 承接不足；卖完还在净流入 = 接着被买
    const after = postNet === 0 ? 'flat' : (f.side === 'sell' ? (postNet > 0 ? 'against' : 'with') : (postNet < 0 ? 'against' : 'with'));
    audited.push({
      ...f,
      day,
      pre: w.pre,
      post: w.post,
      flow: j.flow,
      after,
      slip,
      pos: posInRange(f.price, day.low, day.high),
    });
  }
  return { audited, uncovered };
}

function summarize(audited) {
  const bySide = { buy: [], sell: [] };
  for (const a of audited) (bySide[a.side] || (bySide[a.side] = [])).push(a);
  const out = {};
  for (const [side, list] of Object.entries(bySide)) {
    if (!list.length) continue;
    const count = (flow) => list.filter((a) => a.flow === flow).length;
    const slips = list.map((a) => a.slip).filter((v) => v !== null);
    out[side] = {
      n: list.length,
      against: count('against'),
      with: count('with'),
      flat: count('flat'),
      afterAgainst: list.filter((a) => a.after === 'against').length,
      avgSlip: slips.length ? slips.reduce((s, v) => s + v, 0) / slips.length : null,
    };
  }
  return out;
}

function renderReport({ from, to, audited, uncovered, stats, pad, big }) {
  const out = [];
  out.push(`L2 成交审计 · ${from} ~ ${to} · 成交 ${audited.length + uncovered.length} 笔（对得上 L2 的 ${audited.length} 笔）`);
  out.push('');
  if (audited.length) {
    out.push('  日期时间           标的    名称    方向  成交价     数量      前' + pad + '净额      后' + pad + '净额      价/后VWAP  当日位置  判定');
    for (const a of audited) {
      const pos = a.pos === null ? '  —  ' : `${pad2(Math.round(a.pos * 100))}%`.padStart(4);
      out.push(`  ${a.date.slice(5)} ${a.time}  ${a.symbol}  ${shortName(a.name).padEnd(4, '　')}  ${sideLabel(a.side)}    ${String(a.price).padStart(7)}  ${String(a.qty).padStart(6)}  ${signedMoney(a.pre.net).padStart(9)}  ${signedMoney(a.post.net).padStart(9)}  ${pctText(a.slip).padStart(8)}  ${pos}     ${flowLabel(a.flow)}`);
    }
    out.push('');
  }

  out.push('[统计]');
  for (const [side, s] of Object.entries(stats)) {
    const name = side === 'sell' ? '卖出' : '买入';
    out.push(`  ${name} ${s.n} 笔：逆着主动资金 ${s.against} / 顺着 ${s.with} / 几乎持平 ${s.flat}`
      + `；成交后 ${pad} 分钟仍与这笔方向相反 ${s.afterAgainst} 笔`
      + `；成交价对后 ${pad} 分钟 VWAP 平均 ${s.avgSlip === null ? '—' : pctText(s.avgSlip)}`);
  }
  if (uncovered.length) {
    const syms = [...new Set(uncovered.map((f) => `${f.symbol}${shortName(f.name)}`))];
    out.push(`  对不上 L2 的 ${uncovered.length} 笔：${syms.join('、')}（未订阅/当天无记录，不计入比例）`);
  }
  out.push('');
  out.push(`判定口径：买入时前 ${pad} 分钟主动净额 < −窗口成交额 ${Math.round(NEUTRAL_RATIO * 100)}% 记「逆」，> +${Math.round(NEUTRAL_RATIO * 100)}% 记「顺」；卖出反之；区间内记「平」。`);
  out.push('注：只是逐笔事实对照，不含买卖判断。');
  return out.join('\n');
}

function parseArgs(argv) {
  const opts = { home: process.env.HOMEHOST_HOME || '', member: 'runshine', from: null, to: null, pad: 5, big: 500000, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 后面缺值`);
      i += 1;
      return v;
    };
    if (a === '--home') opts.home = next();
    else if (a === '--member') opts.member = next();
    else if (a === '--from') opts.from = assertDate(next());
    else if (a === '--to') opts.to = assertDate(next());
    else if (a === '--pad') opts.pad = Math.min(30, Math.max(1, Math.round(Number(next()))));
    else if (a === '--big') opts.big = Math.max(1, Math.round(Number(next())));
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`不认识的参数：${a}`);
  }
  return opts;
}

const HELP = `成交审计（逐笔对 L2，只读）

  node scripts/l2-fills-audit.js --home <数据根> --member <成员> --from <YYYY-MM-DD> --to <YYYY-MM-DD>
      [--pad 5] [--big 500000] [--json]

连接：L2PG_HOST / L2PG_PORT / L2PG_USER / L2PG_PASSWORD / L2PG_DB 或 <home>/_secrets/l2pg.json
`;

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(String(e.message));
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  if (!opts.home || !opts.from || !opts.to) {
    console.error('必须给 --home、--from、--to。\n');
    console.error(HELP);
    process.exit(2);
  }

  let cfg;
  try {
    // 数据根下的 _secrets/l2pg.json 优先按 --home 找
    cfg = loadConfig({ ...process.env, HOMEHOST_HOME: process.env.HOMEHOST_HOME || opts.home });
  } catch (e) {
    console.error(String(e.message));
    process.exit(2);
  }
  if (!cfg.password) {
    console.error(`缺数据库密码：设 L2PG_PASSWORD，或写 ${opts.home}\\_secrets\\l2pg.json`);
    process.exit(2);
  }
  const conn = { ...cfg, psql: findPsql() };

  const fills = loadFills(opts);
  if (!fills.length) {
    console.error(`${opts.from} ~ ${opts.to} 没有成交记录`);
    process.exit(1);
  }

  const { audited, uncovered } = audit({
    fills, conn, pad: opts.pad, big: opts.big, log: opts.json ? null : (m) => console.error(m),
  });
  const stats = summarize(audited);

  if (opts.json) {
    console.log(JSON.stringify({
      from: opts.from, to: opts.to, pad: opts.pad, big: opts.big,
      audited, uncovered, stats,
    }, null, 2));
    return;
  }
  console.log(renderReport({ from: opts.from, to: opts.to, audited, uncovered, stats, pad: opts.pad, big: opts.big }));
}

module.exports = { fillSql, judgeFlow, flowLabel, sideLabel, loadFills, audit, summarize, renderReport, parseArgs, NEUTRAL_RATIO };

if (require.main === module) main();
