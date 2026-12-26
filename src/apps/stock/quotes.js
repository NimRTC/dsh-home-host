'use strict';

/**
 * Public quote provider: Tencent (qt.gtimg.cn / web.ifzq.gtimg.cn), no key.
 * The trading calendar comes from the data itself: a date exists only if the
 * provider returned a bar for it, so no holiday table is maintained locally.
 */

const BASE = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
// 同一个数据源（腾讯财经）的另一个入口。2026-12-27 web.ifzq.gtimg.cn 被 WAF 拦截后
// 连续返回 501 页面，而这个域名给的是同样结构的 data.<symbol>.day，所以 provider 仍记
// tencent，策略里的 dataSources 不需要改。主入口失败才退到这里，顺序固定。
const BASE_FALLBACK = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get';
const HOSTS = [BASE, BASE_FALLBACK];
const DEFAULT_COUNT = 60;

function extractCode(target) {
  const m = String(target || '').match(/(?:^|\D)(\d{6})(?!\d)/);
  return m ? m[1] : null;
}

function toSymbol(code) {
  if (!/^\d{6}$/.test(String(code))) throw new Error(`invalid code "${code}"`);
  if (/^[56]/.test(code)) return `sh${code}`;
  if (/^[03]/.test(code)) return `sz${code}`;
  if (/^[48]/.test(code)) return `bj${code}`;
  throw new Error(`unsupported market for code "${code}"`);
}

function parseSeries(json, symbol) {
  const node = json && json.data && json.data[symbol];
  const adjusted = node && node.qfqday;
  const raw = adjusted || (node && node.day);
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('empty series');
  return { adjusted: adjusted ? 'qfq' : 'none', raw };
}

async function fetchSeries(symbol, opts = {}) {
  if (!/^(sh|sz|bj)\d{6}$/.test(String(symbol))) throw new Error(`invalid symbol "${symbol}"`);
  const { count = DEFAULT_COUNT, fetchImpl, timeoutMs = 8000 } = opts;
  // HOMEHOST_OFFLINE=1 keeps every caller honest offline: no network, no estimate.
  const impl = fetchImpl || (process.env.HOMEHOST_OFFLINE === '1'
    ? () => { throw new Error('offline mode (HOMEHOST_OFFLINE=1)'); }
    : fetch);
  let lastError = null;
  for (const host of HOSTS) {
    const url = `${host}?param=${symbol},day,,,${count},qfq`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await impl(url, { signal: controller.signal });
      if (!res || res.ok !== true) throw new Error(`HTTP ${res ? res.status : 'no-response'}`);
      const json = await res.json();
      const { adjusted, raw } = parseSeries(json, symbol);
      return {
        provider: 'tencent',
        source: host === BASE ? 'web.ifzq' : 'proxy.finance',
        symbol,
        adjust: adjusted,
        tradingDays: raw.map((r) => r[0]),
        rows: raw.map((r) => ({
          date: r[0],
          open: Number(r[1]),
          close: Number(r[2]),
          high: Number(r[3]),
          low: Number(r[4]),
          volume: Number(r[5]),
        })),
      };
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('no quote host available');
}


async function fetchDaily(code, opts = {}) {
  return fetchSeries(toSymbol(code), opts);
}

function isTradingDay(series, date) {
  return series.tradingDays.includes(date);
}

function lastTradingDay(series) {
  return series.tradingDays[series.tradingDays.length - 1] || null;
}

/**
 * Objective indicators for one bar. Returns null when the provider has no bar
 * for that date (non-trading day or not yet closed) — never estimates.
 */
function indicatorsAt(series, date) {
  const idx = series.rows.findIndex((r) => r.date === date);
  if (idx < 0) return null;
  const upto = series.rows.slice(0, idx + 1);
  const bar = series.rows[idx];
  const prev = idx > 0 ? series.rows[idx - 1] : null;

  const mean = (arr, key) => arr.reduce((a, b) => a + b[key], 0) / arr.length;
  const ma5 = upto.length >= 5 ? mean(upto.slice(-5), 'close') : null;
  const avgVolume5 = upto.length >= 6 ? mean(upto.slice(-6, -1), 'volume') : null;

  return {
    date,
    close: bar.close,
    prevClose: prev ? prev.close : null,
    pct: prev ? Number((((bar.close - prev.close) / prev.close) * 100).toFixed(2)) : null,
    ma5: ma5 === null ? null : Number(ma5.toFixed(3)),
    aboveMa5: ma5 === null ? null : bar.close > ma5,
    breakdownMa5: ma5 === null ? null : bar.close < ma5,
    volume: bar.volume,
    avgVolume5: avgVolume5 === null ? null : Math.round(avgVolume5),
    volumeRatio: avgVolume5 ? Number((bar.volume / avgVolume5).toFixed(2)) : null,
    bars: upto.length,
  };
}

module.exports = {
  BASE,
  BASE_FALLBACK,
  DEFAULT_COUNT,
  extractCode,
  toSymbol,
  fetchSeries,
  fetchDaily,
  isTradingDay,
  lastTradingDay,
  indicatorsAt,
};
