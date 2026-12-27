'use strict';

/**
 * L2 旁路取证（只读）：给「某只票某一天」拉一份逐笔口径的读数，
 * 用来回答复盘里那句「我当时那一下，盘口和大单流是什么样」。
 *
 * 数据来自本机 PostgreSQL 里老项目落的 L2（库 aistock，表 level2_ticks /
 * level2_orders）。这里**只读**：连接串上强制 default_transaction_read_only，
 * 不写库、不落文件、不碰 tenant 数据，也不进 stock 应用的数据源白名单——
 * 它是一次「取证」，不是账本主链路的一环（原因见 docs/06-trade-review.md 第 5 节）。
 *
 * 用法：
 *   node scripts/l2-evidence.js --symbol 600487 --date 2026-12-21
 *   node scripts/l2-evidence.js --symbol 600487 --date 2026-12-21 \
 *        --at 13:52:40@38.81 --at 14:48:00@38.68 --window 3
 *   node scripts/l2-evidence.js --symbol 600487 --date 2026-12-21 \
 *        --from 13:52:40 --to 14:48:00
 *
 * 连接参数优先走环境变量：L2PG_HOST / L2PG_PORT / L2PG_USER / L2PG_PASSWORD / L2PG_DB；
 * 没有环境变量时读数据根下的 <HOMEHOST_HOME>/_secrets/l2pg.json（仓库里不放凭据）。
 * psql 路径可用 L2PG_PSQL 指定。
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  host: process.env.L2PG_HOST || 'localhost',
  port: process.env.L2PG_PORT || '5432',
  user: process.env.L2PG_USER || 'postgres',
  database: process.env.L2PG_DB || 'aistock',
  big: 500000,        // 大单门槛：单笔成交额 ≥ 50 万元
  window: 3,          // 时点前后各取几分钟
};

// ---------- 纯函数（可单测，不连库） ----------

function assertDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`日期要 YYYY-MM-DD，收到 ${text}`);
  return text;
}

function assertSymbol(text) {
  if (!/^\d{6}$/.test(text)) throw new Error(`股票代码要 6 位数字，收到 ${text}`);
  return text;
}

function assertClock(text) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!m) throw new Error(`时间要 HH:MM 或 HH:MM:SS，收到 ${text}`);
  const [h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
  if (h > 23 || mi > 59 || s > 59) throw new Error(`时间越界：${text}`);
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** `13:52:40@38.81` → { at:'13:52:40', px:38.81 }；不带 @ 时 px 为 null */
function parseAt(text) {
  const [clock, px] = String(text).split('@');
  const at = assertClock(clock);
  if (px === undefined) return { at, px: null };
  const n = Number(px);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--at 里的成交价不合法：${px}`);
  return { at, px: n };
}

function sqlLit(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

/** 元 → 人看的读数；绝对值 ≥1 亿走亿，≥1 万走万 */
function money(yuan) {
  const v = Number(yuan || 0);
  const sign = v < 0 ? '-' : '';
  const a = Math.abs(v);
  if (a >= 1e8) return `${sign}${(a / 1e8).toFixed(2)} 亿`;
  if (a >= 1e4) return `${sign}${(a / 1e4).toFixed(1)} 万`;
  return `${sign}${a.toFixed(0)} 元`;
}

function signedMoney(yuan) {
  const v = Number(yuan || 0);
  if (v > 0) return `+${money(v)}`;
  if (v < 0) return money(v);
  return '0';
}

function qty(shares) {
  const v = Number(shares || 0);
  if (Math.abs(v) >= 1e8) return `${(v / 1e8).toFixed(2)} 亿股`;
  if (Math.abs(v) >= 1e4) return `${(v / 1e4).toFixed(2)} 万股`;
  return `${v.toFixed(0)} 股`;
}

function int(n) {
  const s = String(Math.round(Number(n || 0)));
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function price(n, digits = 2) {
  return Number(n || 0).toFixed(digits);
}

/** 价格在当日高低区间里的位置（0=最低，1=最高），用来判断「买在什么位置」 */
function posInRange(px, low, high) {
  const [p, l, h] = [Number(px), Number(low), Number(high)];
  if (!Number.isFinite(p) || !Number.isFinite(l) || !Number.isFinite(h) || h <= l) return null;
  return (p - l) / (h - l);
}

function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) throw new Error(`不是数字：${v}`);
  return Math.min(hi, Math.max(lo, n));
}

// ---------- SQL 生成（纯字符串，便于断言） ----------

function daySql({ date, symbol, big }) {
  return `with t as (
  select tick_time::time as ts, price, volume, amount, direction
  from level2_ticks where trading_date = ${sqlLit(assertDate(date))} and symbol = ${sqlLit(assertSymbol(symbol))}
)
select json_build_object(
  'ticks', count(*),
  'vol', coalesce(sum(volume), 0),
  'amt', coalesce(sum(amount), 0),
  'low', min(price),
  'high', max(price),
  'open', (array_agg(price order by ts))[1],
  'close', (array_agg(price order by ts desc))[1],
  'vwap', round(coalesce(sum(amount), 0)::numeric / nullif(sum(volume), 0), 4),
  'firstTs', min(ts)::text,
  'lastTs', max(ts)::text,
  'buyAmt', coalesce(sum(amount) filter (where direction = 'buy'), 0),
  'sellAmt', coalesce(sum(amount) filter (where direction = 'sell'), 0),
  'buyN', count(*) filter (where direction = 'buy'),
  'sellN', count(*) filter (where direction = 'sell'),
  'bigBuyAmt', coalesce(sum(amount) filter (where direction = 'buy' and amount >= ${Number(big)}), 0),
  'bigSellAmt', coalesce(sum(amount) filter (where direction = 'sell' and amount >= ${Number(big)}), 0),
  'bigBuyN', count(*) filter (where direction = 'buy' and amount >= ${Number(big)}),
  'bigSellN', count(*) filter (where direction = 'sell' and amount >= ${Number(big)})
) from t;`;
}

function ordersSql({ date, symbol, big }) {
  return `select json_build_object(
  'newBuyN', count(*) filter (where order_type = 'buy'),
  'newSellN', count(*) filter (where order_type = 'sell'),
  'cancelN', count(*) filter (where order_type = 'cancel'),
  'newBuyVol', coalesce(sum(volume) filter (where order_type = 'buy'), 0),
  'newSellVol', coalesce(sum(volume) filter (where order_type = 'sell'), 0),
  'cancelVol', coalesce(sum(volume) filter (where order_type = 'cancel'), 0),
  'bigCancelN', count(*) filter (where order_type = 'cancel' and price * volume >= ${Number(big)})
) from level2_orders
where trading_date = ${sqlLit(assertDate(date))} and symbol = ${sqlLit(assertSymbol(symbol))};`;
}

const NET_EXPR = `case when direction = 'buy' then amount when direction = 'sell' then -amount else 0 end`;

function pointSql({ date, symbol, big, at, window }) {
  const t = assertClock(at);
  const w = clampInt(window, 1, 120);
  return `with t as (
  select tick_time::time as ts, price, volume, amount, direction
  from level2_ticks where trading_date = ${sqlLit(assertDate(date))} and symbol = ${sqlLit(assertSymbol(symbol))}
)
select json_build_object(
  'at', ${sqlLit(t)},
  'win', (select json_build_object(
      'n', count(*), 'vol', coalesce(sum(volume), 0), 'amt', coalesce(sum(amount), 0),
      'net', coalesce(sum(${NET_EXPR}), 0),
      'bigNet', coalesce(sum(${NET_EXPR}) filter (where amount >= ${Number(big)}), 0),
      'low', min(price), 'high', max(price),
      'vwap', round(coalesce(sum(amount), 0)::numeric / nullif(sum(volume), 0), 4)
    ) from t where ts between ${sqlLit(t)}::time - interval '${w} minutes' and ${sqlLit(t)}::time + interval '${w} minutes'),
  'minute', (select json_build_object(
      'amt', coalesce(sum(amount), 0), 'vol', coalesce(sum(volume), 0),
      'net', coalesce(sum(${NET_EXPR}), 0),
      'vwap', round(coalesce(sum(amount), 0)::numeric / nullif(sum(volume), 0), 4)
    ) from t where ts >= ${sqlLit(t)}::time and ts < ${sqlLit(t)}::time + interval '1 minute'),
  'prevMinute', (select json_build_object(
      'amt', coalesce(sum(amount), 0),
      'net', coalesce(sum(${NET_EXPR}), 0)
    ) from t where ts >= ${sqlLit(t)}::time - interval '1 minute' and ts < ${sqlLit(t)}::time),
  'near', (select json_build_object(
      'n', count(*), 'vwap', round(coalesce(sum(amount), 0)::numeric / nullif(sum(volume), 0), 4),
      'low', min(price), 'high', max(price)
    ) from t where ts between ${sqlLit(t)}::time - interval '30 seconds' and ${sqlLit(t)}::time + interval '30 seconds'),
  'before30', (select coalesce(sum(${NET_EXPR}), 0) from t
    where ts < ${sqlLit(t)}::time and ts >= ${sqlLit(t)}::time - interval '30 minutes'),
  'dayBefore', (select coalesce(sum(${NET_EXPR}), 0) from t where ts < ${sqlLit(t)}::time),
  'dayBeforeAmt', (select coalesce(sum(amount), 0) from t where ts < ${sqlLit(t)}::time)
);`;
}

function rangeSql({ date, symbol, big, from, to }) {
  const a = assertClock(from);
  const b = assertClock(to);
  return `with t as (
  select tick_time::time as ts, price, volume, amount, direction
  from level2_ticks where trading_date = ${sqlLit(assertDate(date))} and symbol = ${sqlLit(assertSymbol(symbol))}
)
select json_build_object(
  'from', ${sqlLit(a)}, 'to', ${sqlLit(b)},
  'win', (select json_build_object(
      'n', count(*), 'vol', coalesce(sum(volume), 0), 'amt', coalesce(sum(amount), 0),
      'net', coalesce(sum(${NET_EXPR}), 0),
      'buy', coalesce(sum(amount) filter (where direction = 'buy'), 0),
      'sell', coalesce(sum(amount) filter (where direction = 'sell'), 0),
      'bigNet', coalesce(sum(${NET_EXPR}) filter (where amount >= ${Number(big)}), 0),
      'low', min(price), 'high', max(price),
      'vwap', round(coalesce(sum(amount), 0)::numeric / nullif(sum(volume), 0), 4)
    ) from t where ts >= ${sqlLit(a)}::time and ts <= ${sqlLit(b)}::time),
  'before30', (select coalesce(sum(${NET_EXPR}), 0) from t
    where ts < ${sqlLit(a)}::time and ts >= ${sqlLit(a)}::time - interval '30 minutes'),
  'dayBefore', (select coalesce(sum(${NET_EXPR}), 0) from t where ts < ${sqlLit(a)}::time)
);`;
}

// ---------- 连接参数与 psql 调用 ----------

/**
 * 连接参数：环境变量优先，其次数据根下的 _secrets/l2pg.json。
 * 凭据不进仓库——.json 放在 HOMEHOST_HOME 里，和 tenant 数据同处本机。
 */
function loadConfig(env = process.env) {
  const file = env.L2PG_CONFIG
    || (env.HOMEHOST_HOME ? path.join(env.HOMEHOST_HOME, '_secrets', 'l2pg.json') : null);
  let fromFile = {};
  if (file && fs.existsSync(file)) {
    try {
      fromFile = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`读不了 L2 连接配置 ${file}：${e.message}`);
    }
  }
  const pick = (key) => env[`L2PG_${key.toUpperCase()}`] || fromFile[key.toLowerCase()];
  return {
    host: pick('host') || DEFAULTS.host,
    port: String(pick('port') || DEFAULTS.port),
    user: pick('user') || DEFAULTS.user,
    database: pick('database') || DEFAULTS.database,
    password: pick('password') || '',
    configFile: file && fs.existsSync(file) ? file : null,
  };
}

function findPsql() {
  if (process.env.L2PG_PSQL) return process.env.L2PG_PSQL;
  const onPath = spawnSync('psql', ['--version'], { encoding: 'utf8' });
  if (onPath.status === 0) return 'psql';
  const base = 'C:\\Program Files\\PostgreSQL';
  if (fs.existsSync(base)) {
    const versions = fs.readdirSync(base)
      .filter((d) => /^\d+$/.test(d))
      .sort((x, y) => Number(y) - Number(x));
    for (const v of versions) {
      const exe = path.join(base, v, 'bin', 'psql.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  throw new Error('找不到 psql：设 L2PG_PSQL 指向 psql 可执行文件');
}

function runSql(sql, conn) {  const args = ['-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', conn.database, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql];
  const res = spawnSync(conn.psql, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      PGPASSWORD: conn.password,
      PGCLIENTENCODING: 'UTF8',
      // 只读兜底：即使 SQL 写错也写不进去
      PGOPTIONS: '-c default_transaction_read_only=on',
    },
  });
  if (res.status !== 0) {
    const msg = (res.stderr || '').trim() || `psql 退出码 ${res.status}`;
    throw new Error(`查询失败：${msg}`);
  }
  const text = (res.stdout || '').trim();
  if (!text) return null;
  return JSON.parse(text);
}

// ---------- 报告 ----------

function pct(v) {
  if (v === null || v === undefined) return '—';
  return `${(Number(v) * 100).toFixed(1)}%`;
}

function renderReport({ symbol, date, day, orders, points, range, big, window }) {
  const out = [];
  const share = (part, whole) => (whole ? Number(part) / Number(whole) : null);

  out.push(`L2 取证 · ${symbol} · ${date}`);
  out.push('');

  if (!day || !Number(day.ticks)) {
    out.push('  这天没有 L2 记录。可能是：不在订阅名单里（ETF 没订）、非交易日、或抓取当天没起来。');
    return out.join('\n');
  }

  out.push('[全天]');
  out.push(`  价格  开 ${price(day.open)}  高 ${price(day.high)}  低 ${price(day.low)}  收 ${price(day.close)}  VWAP ${price(day.vwap)}`);
  out.push(`  成交  ${qty(day.vol)}  ${money(day.amt)}  ${int(day.ticks)} 笔（${day.firstTs}–${day.lastTs}）`);
  out.push(`  主动  买 ${money(day.buyAmt)} / 卖 ${money(day.sellAmt)} / 净 ${signedMoney(day.buyAmt - day.sellAmt)}（笔数 买 ${int(day.buyN)} / 卖 ${int(day.sellN)}）`);
  const bigNet = Number(day.bigBuyAmt) - Number(day.bigSellAmt);
  out.push(`  大单（单笔 ≥ ${money(big)}）  买 ${money(day.bigBuyAmt)} / 卖 ${money(day.bigSellAmt)} / 净 ${signedMoney(bigNet)}`
    + `（${int(day.bigBuyN)} / ${int(day.bigSellN)} 笔，占成交额 ${pct(share(Number(day.bigBuyAmt) + Number(day.bigSellAmt), day.amt))}）`);
  out.push('');

  if (orders && Number(orders.newBuyN) + Number(orders.newSellN) > 0) {
    const newVol = Number(orders.newBuyVol) + Number(orders.newSellVol);
    out.push('[委托与撤单]');
    out.push(`  新增  买 ${int(orders.newBuyN)} 笔 / 卖 ${int(orders.newSellN)} 笔   撤单 ${int(orders.cancelN)} 笔`);
    out.push(`  撤单量占新增委托量 ${pct(share(orders.cancelVol, newVol))}   大额撤单（≥ ${money(big)}）${int(orders.bigCancelN)} 笔`);
    out.push('');
  }

  for (const p of points || []) {
    const w = p.win || {};
    if (!Number(w.n)) {
      out.push(`[时点 ${p.at} ±${window} 分钟]  这个窗口里没有成交，跳过`);
      out.push('');
      continue;
    }
    out.push(`[时点 ${p.at} ±${window} 分钟]`);
    out.push(`  价格  ${price(w.low)}–${price(w.high)}   窗口 VWAP ${price(w.vwap)}`);
    out.push(`  窗口  成交 ${money(w.amt)}（${qty(w.vol)}）   主动净额 ${signedMoney(w.net)}   大单净额 ${signedMoney(w.bigNet)}`);
    if (p.minute && Number(p.minute.amt)) {
      out.push(`  起 1 分钟  成交 ${money(p.minute.amt)}   主动净额 ${signedMoney(p.minute.net)}   VWAP ${price(p.minute.vwap)}`);
    }
    if (p.near && Number(p.near.n)) {
      out.push(`  ±30 秒  ${int(p.near.n)} 笔   VWAP ${price(p.near.vwap)}   价格 ${price(p.near.low)}–${price(p.near.high)}`);
    }
    out.push(`  进场环境  该时点前 30 分钟净额 ${signedMoney(p.before30)}   到该时点累计 ${signedMoney(p.dayBefore)}（成交 ${money(p.dayBeforeAmt)}）`);
    if (p.px != null) {
      const pos = posInRange(p.px, day.low, day.high);
      out.push(`  你的成交价 ${price(p.px)}  在当日区间 ${pct(pos)} 位置（0=最低 1=最高）   对窗口 VWAP ${p.px >= w.vwap ? '+' : ''}${(((p.px - w.vwap) / w.vwap) * 100).toFixed(2)}%`);
    }
    out.push('');
  }

  if (range && range.win && Number(range.win.n)) {
    const w = range.win;
    out.push(`[区间 ${range.from} → ${range.to}]`);
    out.push(`  价格  ${price(w.low)}–${price(w.high)}   区间 VWAP ${price(w.vwap)}`);
    out.push(`  成交  ${money(w.amt)}（${qty(w.vol)}，${int(w.n)} 笔）   主动 买 ${money(w.buy)} / 卖 ${money(w.sell)} / 净 ${signedMoney(w.net)}`);
    out.push(`  大单净额 ${signedMoney(w.bigNet)}   区间开始前 30 分钟净额 ${signedMoney(range.before30)}   到区间起点累计 ${signedMoney(range.dayBefore)}`);
    out.push('');
  }

  out.push('注：以上都是逐笔口径的事实读数，不含买卖判断；口径与边界见 docs/06-trade-review.md。');
  return out.join('\n');
}

// ---------- CLI ----------

function parseArgs(argv) {
  const opts = { at: [], from: null, to: null, json: false, window: DEFAULTS.window, big: DEFAULTS.big };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 后面缺值`);
      i += 1;
      return v;
    };
    if (a === '--symbol') opts.symbol = assertSymbol(next());
    else if (a === '--date') opts.date = assertDate(next());
    else if (a === '--at') opts.at.push(parseAt(next()));
    else if (a === '--from') opts.from = assertClock(next());
    else if (a === '--to') opts.to = assertClock(next());
    else if (a === '--window') opts.window = clampInt(next(), 1, 120);
    else if (a === '--big') opts.big = Math.max(1, Math.round(Number(next())));
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`不认识的参数：${a}`);
  }
  return opts;
}

const HELP = `L2 旁路取证（只读 PostgreSQL，不进账本主链路）

  node scripts/l2-evidence.js --symbol <6位> --date <YYYY-MM-DD>
      [--at HH:MM[:SS][@成交价]] ...   # 可多次，看时点前后窗口
      [--window 3]                     # 窗口半径分钟，默认 3
      [--from HH:MM] [--to HH:MM]      # 看一段区间
      [--big 500000]                   # 大单门槛（元），默认 50 万
      [--json]

连接：L2PG_HOST / L2PG_PORT / L2PG_USER / L2PG_PASSWORD / L2PG_DB，psql 路径 L2PG_PSQL。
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
  if (!opts.symbol || !opts.date) {
    console.error('必须给 --symbol 和 --date。\n');
    console.error(HELP);
    process.exit(2);
  }
  if ((opts.from && !opts.to) || (!opts.from && opts.to)) {
    console.error('--from 和 --to 要成对给');
    process.exit(2);
  }

  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    console.error(String(e.message));
    process.exit(2);
  }
  if (!cfg.password) {
    console.error(`缺数据库密码：设 L2PG_PASSWORD，或写 ${cfg.configFile || '<HOMEHOST_HOME>/_secrets/l2pg.json'}`);
    process.exit(2);
  }
  const conn = { ...cfg, psql: findPsql() };

  const base = { date: opts.date, symbol: opts.symbol, big: opts.big };
  try {
    const day = runSql(daySql(base), conn);
    const orders = runSql(ordersSql(base), conn);
    const points = opts.at.map(({ at, px }) => ({ ...runSql(pointSql({ ...base, at, window: opts.window }), conn), px }));
    const range = opts.from ? runSql(rangeSql({ ...base, from: opts.from, to: opts.to }), conn) : null;

    if (opts.json) {
      console.log(JSON.stringify({ symbol: opts.symbol, date: opts.date, big: opts.big, day, orders, points, range }, null, 2));
      return;
    }
    console.log(renderReport({
      symbol: opts.symbol, date: opts.date, day, orders, points, range, big: opts.big, window: opts.window,
    }));
  } catch (e) {
    console.error(String(e.message));
    process.exit(1);
  }
}

module.exports = {
  assertDate, assertSymbol, assertClock, parseAt, money, signedMoney, qty, int, posInRange, pct,
  daySql, ordersSql, pointSql, rangeSql, renderReport, parseArgs,
  loadConfig, runSql, findPsql, NET_EXPR, DEFAULTS,
};

if (require.main === module) main();
