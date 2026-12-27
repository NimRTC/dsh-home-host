'use strict';

/**
 * 时点检查：把「什么时候不该下手」写成可判定的条件，盘中可跑、收盘后可复盘。
 *
 * 三条约束（前两条进判定，第三条只做观察）：
 *   C1 追高：价格在当日 VWAP 之上、且 5 分钟动量 > 0 时，不宜一次性买完
 *   C2 接跌：同票当日第 2 笔及以后的买入，若前 5 分钟主动资金明显净流出，不宜再买
 *   C3 砸盘：卖出时 5 分钟动量 ≤ −0.3%（急跌中），先记观察，不参与判定
 *
 * 依据与样本量见 docs/06-trade-review.md 5c：上周 23 笔里，落进 C1 的买入后 30 分钟
 * 平均 −0.40%，不落进的 −0.15%。样本只有 23 笔，这是假设不是定理。
 *
 * 只用读数说话，不给买卖方向；阈值都可以用参数改。
 *
 * 单点：node scripts/l2-timing-check.js --symbol 600487 --date 2026-12-21 --at 13:52:40 --side buy
 * 批量：node scripts/l2-timing-check.js --home D:\dsh-data --member runshine --from 2026-12-21 --to 2026-12-25
 */

const { loadConfig, runSql, findPsql, money, signedMoney, qty, int, posInRange } = require('./l2-evidence.js');
const { loadFills } = require('./l2-fills-audit.js');

const NET = `case when direction = 'buy' then amount when direction = 'sell' then -amount else 0 end`;

// 默认阈值（都可改）
const TH = {
  momentum: 0,        // C1：5 分钟动量 > 0 视为「正在上冲」
  vwapBand: 0,        // C1：价格在当日 VWAP 之上多少以内不拦（0 = 只要在上方就算）
  flowRatio: 0.02,    // C2：前 5 分钟净额占该窗口成交额 ≤ −2% 视为「明显流出」
  crushMomentum: -0.003, // C3：5 分钟动量 ≤ −0.3% 视为急跌中卖出
  pad: 5,
};

// ---------- 读数 ----------

function readingSql(date, symbol, at) {
  return `with t as (
  select tick_time::time as ts, price, volume, amount, direction
  from level2_ticks where trading_date = '${date}' and symbol = '${symbol}'
), o as (
  select order_time::time as ts, order_type, volume
  from level2_orders where trading_date = '${date}' and symbol = '${symbol}'
)
select json_build_object(
  'ticks', (select count(*) from t),
  'px_at', (select price from t where ts <= '${at}'::time order by ts desc limit 1),
  'day_low', (select min(price) from t),
  'day_high', (select max(price) from t),
  'day_vwap', (select round(sum(amount)::numeric / nullif(sum(volume), 0), 4) from t),
  'day_amt', (select coalesce(sum(amount), 0) from t),
  'close', (select price from t order by ts desc limit 1),
  'pre5_px', (select price from t where ts <= '${at}'::time - interval '${TH.pad} minutes' order by ts desc limit 1),
  'pre5_net', (select coalesce(sum(${NET}), 0) from t
     where ts >= '${at}'::time - interval '${TH.pad} minutes' and ts < '${at}'::time),
  'pre5_amt', (select coalesce(sum(amount), 0) from t
     where ts >= '${at}'::time - interval '${TH.pad} minutes' and ts < '${at}'::time),
  'pre30_net', (select coalesce(sum(${NET}), 0) from t
     where ts >= '${at}'::time - interval '30 minutes' and ts < '${at}'::time),
  'pre30_amt', (select coalesce(sum(amount), 0) from t
     where ts >= '${at}'::time - interval '30 minutes' and ts < '${at}'::time),
  'cancel_ratio', (select case when coalesce(sum(volume) filter (where order_type <> 'cancel'), 0) = 0 then null
      else sum(volume) filter (where order_type = 'cancel')::numeric
         / sum(volume) filter (where order_type <> 'cancel') end
     from o where ts >= '${at}'::time - interval '${TH.pad} minutes' and ts < '${at}'::time),
  'p30', (select price from t where ts >= '${at}'::time + interval '30 minutes' order by ts limit 1),
  'p60', (select price from t where ts >= '${at}'::time + interval '60 minutes' order by ts limit 1)
);`;
}

/** 把一行原始读数算成判定要用的比值；成交价可选（不给就用当时市场最后一口价） */
function computeReadings(raw, { price = null, side = 'buy' } = {}) {
  const px = price !== null ? Number(price) : Number(raw.px_at);
  const dayVwap = Number(raw.day_vwap);
  return {
    px,
    marketPx: Number(raw.px_at),
    pos: posInRange(px, raw.day_low, raw.day_high),
    vsVwap: dayVwap ? px / dayVwap - 1 : null,
    mom: raw.pre5_px ? Number(raw.px_at) / Number(raw.pre5_px) - 1 : null,
    pre5Net: Number(raw.pre5_net || 0),
    pre5Amt: Number(raw.pre5_amt || 0),
    pre30Net: Number(raw.pre30_net || 0),
    pre30Amt: Number(raw.pre30_amt || 0),
    flowRatio: Number(raw.pre5_amt) ? Number(raw.pre5_net) / Number(raw.pre5_amt) : null,
    cancelRatio: raw.cancel_ratio === null || raw.cancel_ratio === undefined ? null : Number(raw.cancel_ratio),
    ret30: raw.p30 && px ? Number(raw.p30) / px - 1 : null,
    ret60: raw.p60 && px ? Number(raw.p60) / px - 1 : null,
    retClose: raw.close && px ? Number(raw.close) / px - 1 : null,
    dayAmt: Number(raw.day_amt || 0),
    side,
  };
}

/**
 * 三条约束判定。priorBuys = 同票当日这天之前已经发生的买入笔数。
 * 返回 [{code, hit, label, detail}]，hit=true 表示「触碰了这条」。
 */
function evaluate(r, { priorBuys = 0, th = TH } = {}) {
  const out = [];
  const isBuy = r.side !== 'sell';

  if (isBuy) {
    const vwapHit = r.vsVwap !== null && r.vsVwap > th.vwapBand;
    const momHit = r.mom !== null && r.mom > th.momentum;
    out.push({
      code: 'C1',
      hit: vwapHit && momHit,
      label: '追高',
      detail: `价/VWAP ${fmtPct(r.vsVwap)}、5 分钟动量 ${fmtPct(r.mom)}`,
    });
    out.push({
      code: 'C2',
      hit: priorBuys >= 1 && r.flowRatio !== null && r.flowRatio <= -th.flowRatio,
      label: '接跌',
      detail: `当日第 ${priorBuys + 1} 笔买入、前 ${th.pad} 分钟资金占额 ${fmtPct(r.flowRatio)}`,
    });
  } else {
    out.push({
      code: 'C3',
      hit: r.mom !== null && r.mom <= th.crushMomentum,
      label: '急跌砸',
      detail: `5 分钟动量 ${fmtPct(r.mom)}`,
      observe: true, // 只观察，不参与「合适/不合适」
    });
  }
  return out;
}

function fmtPct(v) {
  if (v === null || v === undefined) return '—';
  const n = Number(v) * 100;
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

/** 单笔结论：纪律（事前）+ 结果（事后）分开说，不合成一个分数 */
function verdict(r, checks) {
  const hard = checks.filter((c) => c.hit && !c.observe);
  if (hard.length) return { discipline: '不合适', reason: hard.map((c) => c.label).join('+') };
  return { discipline: '合规', reason: '' };
}

/** 结果口径：买入看后 30 分钟是否 ≥ 0（占没占到便宜）；卖出反过来 */
function outcome(r) {
  if (r.ret30 === null) return null;
  if (r.side === 'sell') return r.ret30 <= 0 ? 'good' : 'bad';
  return r.ret30 >= 0 ? 'good' : 'bad';
}

// ---------- 批量 ----------

function auditBatch({ fills, conn, th }) {
  const rows = [];
  const priorCount = new Map(); // date|symbol -> 已发生的买入笔数
  for (const f of fills) {
    const key = `${f.date}|${f.symbol}`;
    const priorBuys = f.side === 'buy' ? (priorCount.get(key) || 0) : 0;
    const raw = runSql(readingSql(f.date, f.symbol, f.time), conn);
    if (!raw || !Number(raw.ticks)) {
      rows.push({ fill: f, missing: true });
      if (f.side === 'buy') priorCount.set(key, priorBuys + 1);
      continue;
    }
    const r = computeReadings(raw, { price: f.price, side: f.side });
    const checks = evaluate(r, { priorBuys, th });
    rows.push({ fill: f, readings: r, checks, ...verdict(r, checks), outcome: outcome(r) });
    if (f.side === 'buy') priorCount.set(key, priorBuys + 1);
  }
  return rows;
}

function summarizeBatch(rows) {
  const ok = rows.filter((x) => x.readings);
  const buys = ok.filter((x) => x.fill.side === 'buy');
  const sells = ok.filter((x) => x.fill.side === 'sell');
  const avg = (list, k) => {
    const v = list.map((x) => x.readings[k]).filter((n) => n !== null && n !== undefined);
    return v.length ? v.reduce((s, n) => s + n, 0) / v.length : null;
  };
  const group = (list, pred) => list.filter(pred);
  return {
    total: rows.length,
    covered: ok.length,
    missing: rows.filter((x) => x.missing).length,
    buys: {
      n: buys.length,
      bad: group(buys, (x) => x.discipline === '不合适').length,
      c1: group(buys, (x) => x.checks.some((c) => c.code === 'C1' && c.hit)).length,
      c2: group(buys, (x) => x.checks.some((c) => c.code === 'C2' && c.hit)).length,
      ret30Bad: avg(group(buys, (x) => x.discipline === '不合适'), 'ret30'),
      ret30Ok: avg(group(buys, (x) => x.discipline === '合规'), 'ret30'),
    },
    sells: {
      n: sells.length,
      c3: group(sells, (x) => x.checks.some((c) => c.code === 'C3' && c.hit)).length,
      ret30: avg(sells, 'ret30'),
    },
  };
}

// ---------- 输出 ----------

function pctCell(v) {
  if (v === null || v === undefined) return '   —  ';
  const n = v * 100;
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`.padStart(7);
}

function renderSingle({ symbol, date, at, r, checks, disc, th }) {
  const out = [];
  out.push(`时点检查 · ${symbol} · ${date} ${at}（${r.side === 'sell' ? '卖' : '买'}）`);
  out.push('');
  out.push(`  当时价 ${r.px}（市场最后一口 ${r.marketPx}）   当日区间位置 ${r.pos === null ? '—' : Math.round(r.pos * 100) + '%'}`);
  out.push(`  价 / 当日VWAP ${fmtPct(r.vsVwap)}   5 分钟动量 ${fmtPct(r.mom)}   当日成交 ${money(r.dayAmt)}`);
  out.push(`  前 ${th.pad} 分钟 ${signedMoney(r.pre5Net)}（占额 ${fmtPct(r.flowRatio)}）   前 30 分钟 ${signedMoney(r.pre30Net)}`);
  out.push(`  ${th.pad} 分钟撤单率 ${r.cancelRatio === null ? '—' : Math.round(r.cancelRatio * 100) + '%'}`
    + `   之后 30 分钟 ${pctCell(r.ret30)} / 60 分钟 ${pctCell(r.ret60)} / 到收盘 ${pctCell(r.retClose)}`);
  out.push('');
  out.push('[判定]');
  for (const c of checks) {
    const flag = c.hit ? (c.observe ? '○ 观察' : '✗ 触碰') : '✓ 未触碰';
    out.push(`  ${flag}  ${c.code} ${c.label}  ${c.detail}`);
  }
  out.push('');
  out.push(`  纪律：${disc.discipline}${disc.reason ? `（${disc.reason}）` : ''}`);
  out.push('  注：只判「这个时点该不该动手」，不判该不该买这只票。');
  return out.join('\n');
}

function renderBatch({ from, to, rows, stats, th }) {
  const out = [];
  out.push(`时点纪律复核 · ${from} ~ ${to} · 成交 ${stats.total} 笔（对得上 L2 的 ${stats.covered} 笔）`);
  out.push('');
  out.push('  时间            标的    方向  价        位置  VWAP    动量    前5占额  纪律        依据      后30m   结论');
  for (const x of rows) {
    const t = `${x.fill.date.slice(5)} ${x.fill.time}`;
    if (x.missing) {
      out.push(`  ${t}  ${x.fill.symbol}  ${x.fill.side === 'buy' ? '买' : '卖'}  ${String(x.fill.price).padStart(8)}    —      —      —       —     无 L2       —          —`);
      continue;
    }
    const r = x.readings;
    const hits = x.checks.filter((c) => c.hit).map((c) => c.code).join(',') || '—';
    const res = x.outcome === 'good' ? '占到便宜' : x.outcome === 'bad' ? '没占到' : '—';
    out.push(`  ${t}  ${r.fillSymbol || x.fill.symbol}  ${x.fill.side === 'buy' ? '买' : '卖'}  ${String(x.fill.price).padStart(8)}`
      + `  ${String(r.pos === null ? '—' : Math.round(r.pos * 100) + '%').padStart(4)}`
      + ` ${pctCell(r.vsVwap)} ${pctCell(r.mom)} ${pctCell(r.flowRatio)}`
      + `  ${(x.discipline + (x.reason ? '·' + x.reason : '')).padEnd(10, '　')} ${hits.padEnd(8)} ${pctCell(r.ret30)}  ${res}`);
  }
  out.push('');
  out.push('[汇总]');
  out.push(`  买入 ${stats.buys.n} 笔：不合适 ${stats.buys.bad}（C1 追高 ${stats.buys.c1} / C2 接跌 ${stats.buys.c2}）`
    + `   不合适组后 30 分钟 ${pctCell(stats.buys.ret30Bad)}   合规组 ${pctCell(stats.buys.ret30Ok)}`);
  out.push(`  卖出 ${stats.sells.n} 笔：C3（急跌中砸）${stats.sells.c3} 笔（观察项，不参与判定）   后 30 分钟平均 ${pctCell(stats.sells.ret30)}`);
  if (stats.missing) out.push(`  无 L2 记录 ${stats.missing} 笔：未订阅/当天无数据，不计入复核`);
  out.push('');
  out.push(`阈值：C1 价 > VWAP${th.vwapBand === 0 ? '' : ` + ${fmtPct(th.vwapBand)}`} 且动量 > ${fmtPct(th.momentum)}；`
    + `C2 第 2 笔起且前 ${th.pad} 分钟资金占额 ≤ ${fmtPct(-th.flowRatio)}；C3 动量 ≤ ${fmtPct(th.crushMomentum)}（观察）`);
  out.push('注：纪律是事前判的，结果是事后算的，两列分开看；样本只有上周 23 笔，只能当假设。');
  return out.join('\n');
}

// ---------- CLI ----------

function parseArgs(argv) {
  const o = {
    home: process.env.HOMEHOST_HOME || '', member: 'runshine', from: null, to: null,
    symbol: null, date: null, at: null, side: 'buy', px: null, json: false, th: { ...TH },
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 后面缺值`);
      i += 1;
      return v;
    };
    if (a === '--home') o.home = next();
    else if (a === '--member') o.member = next();
    else if (a === '--from') o.from = next();
    else if (a === '--to') o.to = next();
    else if (a === '--symbol') o.symbol = next();
    else if (a === '--date') o.date = next();
    else if (a === '--at') o.at = next();
    else if (a === '--side') {
      const v = next();
      if (!['buy', 'sell'].includes(v)) throw new Error('--side 只认 buy / sell');
      o.side = v;
    } else if (a === '--px') o.px = Number(next());
    else if (a === '--momentum') o.th.momentum = Number(next()) / 100;
    else if (a === '--vwap-band') o.th.vwapBand = Number(next()) / 100;
    else if (a === '--flow-ratio') o.th.flowRatio = Math.abs(Number(next())) / 100;
    else if (a === '--crush') o.th.crushMomentum = Number(next()) / 100;
    else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`不认识的参数：${a}`);
  }
  return o;
}

const HELP = `时点检查（只读数，不给方向）

单点：
  node scripts/l2-timing-check.js --symbol 600487 --date 2026-12-21 --at 13:52:40 [--side buy|sell] [--px 38.81]
批量复核：
  node scripts/l2-timing-check.js --home <数据根> --member <成员> --from 2026-12-21 --to 2026-12-25

阈值（百分数写法）：
  --momentum 0         C1 动量门槛，默认 0
  --vwap-band 0        C1 允许在 VWAP 上方多少以内，默认 0
  --flow-ratio 2       C2 前 5 分钟资金占额门槛，默认 2（%）
  --crush -0.3         C3 急跌动量，默认 -0.3（观察项）
`;

function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(String(e.message));
    process.exit(2);
  }
  if (o.help) {
    console.log(HELP);
    return;
  }

  let cfg;
  try {
    cfg = loadConfig({ ...process.env, HOMEHOST_HOME: process.env.HOMEHOST_HOME || o.home });
  } catch (e) {
    console.error(String(e.message));
    process.exit(2);
  }
  if (!cfg.password) {
    console.error('缺数据库密码：设 L2PG_PASSWORD，或写 <数据根>/_secrets/l2pg.json');
    process.exit(2);
  }
  const conn = { ...cfg, psql: findPsql() };

  try {
    if (o.symbol && o.date && o.at) {
      const raw = runSql(readingSql(o.date, o.symbol, o.at), conn);
      if (!raw || !Number(raw.ticks)) {
        console.error(`${o.date} ${o.symbol} 没有 L2 记录（未订阅/非交易日/超留存期）`);
        process.exit(1);
      }
      const r = computeReadings(raw, { price: o.px, side: o.side });
      const checks = evaluate(r, { th: o.th });
      const disc = verdict(r, checks);
      if (o.json) {
        console.log(JSON.stringify({ symbol: o.symbol, date: o.date, at: o.at, readings: r, checks, verdict: disc }, null, 2));
        return;
      }
      console.log(renderSingle({ symbol: o.symbol, date: o.date, at: o.at, r, checks, disc, th: o.th }));
      return;
    }

    if (o.home && o.from && o.to) {
      const fills = loadFills({ home: o.home, member: o.member, from: o.from, to: o.to });
      if (!fills.length) {
        console.error(`${o.from} ~ ${o.to} 没有成交记录`);
        process.exit(1);
      }
      const rows = auditBatch({ fills, conn, th: o.th });
      const stats = summarizeBatch(rows);
      if (o.json) {
        console.log(JSON.stringify({ from: o.from, to: o.to, stats, rows }, null, 2));
        return;
      }
      console.log(renderBatch({ from: o.from, to: o.to, rows, stats, th: o.th }));
      return;
    }

    console.error('要么给 --symbol/--date/--at（单点），要么给 --home/--from/--to（批量）\n');
    console.error(HELP);
    process.exit(2);
  } catch (e) {
    console.error(String(e.message));
    process.exit(1);
  }
}

module.exports = {
  TH, readingSql, computeReadings, evaluate, verdict, outcome,
  auditBatch, summarizeBatch, renderSingle, renderBatch, parseArgs, fmtPct,
};

if (require.main === module) main();
