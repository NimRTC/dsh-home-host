'use strict';

// 工作日盘后提醒：只回答「现在该做什么」，不生成、不写任何预期。
//
// 为什么放在 CLI 而不是定时器里：定时器只负责到点触发，判断「今天是不是交易日、
// 今天记了没有、哪几条该回填」是同一种口径的事，必须和台账/日历共用一份实现，
// 否则定时器会说出和账本不一致的话。落盘（日志）也只在这里做。

const fs = require('node:fs');
const path = require('node:path');
const ledger = require('./ledger');
const report = require('./report');
const positionsStore = require('./positions');
const review = require('./review');
const { resolveMemberPath } = require('../../tenant');

const LOOKBACK_DAYS = 21; // 回看三周，足够覆盖「逾期」与「未到期待回填」

const REASONS = {
  TRADING_DAY_NOT_RECORDED: 'trading-day-not-recorded',
  BACKFILL_DUE: 'backfill-due',
  OVERDUE: 'overdue',
  NOT_TRADING_DAY: 'not-trading-day',
  ALREADY_RECORDED: 'already-recorded',
  CALENDAR_UNKNOWN: 'calendar-unknown',
  CALENDAR_NOT_PUBLISHED: 'calendar-not-yet-published',
  BEFORE_CLOSE: 'before-close',
};

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtLocal(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shiftDate(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** 收盘时间之前不该催复盘：日志与提醒都要能复现这个判断。 */
function beforeClose(now) {
  return now.getHours() * 60 + now.getMinutes() < 15 * 60;
}

function logPath(home, member, month) {
  return resolveMemberPath(home, member, 'stock', 'reminders', `${month}.log`);
}

function appendLog({ home, member, date, line }) {
  const file = logPath(home, member, date.slice(0, 7));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, line.endsWith('\n') ? line : `${line}\n`, 'utf8');
  return path.relative(home, file).split(path.sep).join('/');
}

function composeMessage({ isTradingDay, calendarError, calendarStale, recordedToday, pendingDue, overdue, early }) {
  if (calendarStale) {
    return '交易日历还没更新到这一天（今天的 K 线还没出），不判定是不是交易日，也不推定逾期；收盘后重跑一次即可。';
  }
  if (calendarError) {
    return `取不到交易日历（${calendarError}），今天算不算交易日无法判定：不强推复盘，也不推定逾期。要用的话手动跑 stock report 看已回填情况。`;
  }
  if (early) return '还没到收盘时间，盘后提醒不提前发。';
  const gap = [];
  if (pendingDue > 0) gap.push(`${pendingDue} 条已到验证时点待回填`);
  if (overdue > 0) gap.push(`${overdue} 条已逾期`);
  if (isTradingDay === false) {
    // 非交易日也不该把「有东西没回填」说成「没任务」
    return gap.length > 0
      ? `今天是非交易日（按交易日历）；另有 ${gap.join('、')}，可以顺手补掉。`
      : '今天是非交易日（按交易日历），没有盘后复盘任务。';
  }
  const parts = [];
  if (recordedToday === 0) parts.push('今天还没记预期');
  else parts.push(`今天已记 ${recordedToday} 条`);
  if (gap.length > 0) parts.push(...gap);
  return `${parts.join('，')}。`;
}

/**
 * @returns {Promise<object>} 结构化判断 + 一句人话；默认不写任何文件。
 */
async function buildReminder({ home, member, tenant, date, now = new Date(), log = false, deps = {} }) {
  const day = date || fmtLocal(now);
  const { calendar, calendarError } = await report.loadCalendar(tenant, deps);

  // 「逾期」必须按今天为止的交易日算，而不是按整条日历（否则明天还没到的日子会把
  // 昨天的待回填误判成逾期）。
  const asOf = calendar
    ? { ...calendar, tradingDays: calendar.tradingDays.filter((d) => d <= day) }
    : null;

  // 「有没有这根 bar」只能判定过去：日历的最新一根之后（含明天）一律是未定，
  // 不能因为「还没出 K 线」就把明天说成非交易日。历史日期没有 bar 才是真的没开市。
  let isTradingDay = null;
  let calendarStale = false;
  if (calendar) {
    if (calendar.tradingDays.includes(day)) isTradingDay = true;
    else if (calendar.latest && day > calendar.latest) {
      // 日历没到这一天：周末可以确定不是交易日（不需要 K 线），工作日只能说未定。
      const dow = new Date(`${day}T00:00:00`).getDay();
      if (dow === 0 || dow === 6) isTradingDay = false;
      else { isTradingDay = null; calendarStale = true; }
    } else isTradingDay = false;
  }

  const { text, lines } = ledger.readLedger(home, member, day);
  const recordedToday = ledger.countEntries(text);

  const from = shiftDate(day, -LOOKBACK_DAYS);
  const entries = ledger.readRange(home, member, from, day);
  const summary = report.summarize(entries, asOf);

  // 已到验证时点但还没逾期的那批，才是「今天该回填」的主体。
  // 今天刚记的条目验证时点通常就是今天收盘，不催：留着明天回填更稳。
  const due = summary.rows.filter((r) => r.pending && r.verifyDate && r.verifyDate < day);
  const overdueRows = summary.rows.filter((r) => r.state === 'overdue');
  const unknownRows = summary.rows.filter((r) => r.state === 'overdue-unknown');

  const early = calendar && isTradingDay === true && day === fmtLocal(now) && beforeClose(now);

  // 止损与时限是每天收盘都要看的，不该只活在 `stock review` 里：盘后提醒顺手把
  // 已跌破止损、已到期（或剩 1 日）、R4 已触发但没声明的仓报出来。
  // 这里复用 review.buildPositions，口径与复盘第 4 节完全同一份，不另写一套。
  let positionBrief = null;
  let positionProblems = [];
  if (!calendarError) {
    try {
      positionProblems = await review.positionProblems({
        home, member, date: day, tenant, deps,
      });
      positionBrief = positionProblems.summary;
    } catch (err) {
      positionBrief = { error: err.message };
    }
  }

  const reasons = [];
  if (calendarError) reasons.push(REASONS.CALENDAR_UNKNOWN);
  if (calendarStale) reasons.push(REASONS.CALENDAR_NOT_PUBLISHED);
  if (isTradingDay === false) reasons.push(REASONS.NOT_TRADING_DAY);
  if (early) reasons.push(REASONS.BEFORE_CLOSE);
  if (isTradingDay === true && !early && recordedToday === 0) reasons.push(REASONS.TRADING_DAY_NOT_RECORDED);
  if (overdueRows.length > 0) reasons.push(REASONS.OVERDUE);
  else if (due.length > 0) reasons.push(REASONS.BACKFILL_DUE);
  if (isTradingDay === true && recordedToday > 0 && due.length === 0 && overdueRows.length === 0) {
    reasons.push(REASONS.ALREADY_RECORDED);
  }

  const shouldRemind = isTradingDay === true && !early
    && (recordedToday === 0 || due.length > 0 || overdueRows.length > 0);

  const posLine = positionProblems && positionProblems.items && positionProblems.items.length
    ? `持仓要处理：${positionProblems.items.map((i) => `${i.target} ${i.text}`).join('；')}。`
    : (positionProblems && positionProblems.summary && positionProblems.summary.held
      ? `持仓 ${positionProblems.summary.held} 只，今天没有碰到止损或时限。`
      : '');
  const message = [composeMessage({
    isTradingDay,
    calendarError,
    calendarStale,
    recordedToday,
    pendingDue: due.length,
    overdue: overdueRows.length,
    early,
  }), posLine].filter(Boolean).join(' ');

  const hasBackfill = due.length > 0 || overdueRows.length > 0;
  // 持仓有问题时，哪怕今天没记录也值得提醒（止损/到期不看你今天记没记）
  const shouldRemindWithPositions = shouldRemind
    || (isTradingDay === true && !early && !!(positionProblems && positionProblems.items && positionProblems.items.length));

  const result = {
    app: 'stock',
    command: 'remind',
    status: 'ok',
    date: day,
    isTradingDay,
    calendarError: calendarError || null,
    early,
    recordedToday,
    remainingToday: recordedToday >= ledger.ENTRY_LIMIT ? 0 : ledger.ENTRY_LIMIT - recordedToday,
    pendingDue: due.length,
    overdue: overdueRows.length,
    overdueUnknown: unknownRows.length,
    shouldRemind: shouldRemindWithPositions,
    reasons,
    dueItems: due.map((r) => ({ date: r.date, id: r.id, target: r.target, verifyDate: r.verifyDate })),
    overdueItems: overdueRows.map((r) => ({ date: r.date, id: r.id, target: r.target, verifyDate: r.verifyDate, daysAfter: r.daysAfter })),
    message,
    positions: positionProblems ? { summary: positionProblems.summary, items: positionProblems.items, waived: positionProblems.waived } : null,
    // 有欠账就先还账，哪怕今天是非交易日；否则只在交易日提醒记录。
    nextAction: hasBackfill ? 'backfill-first' : (shouldRemindWithPositions ? (positionProblems && positionProblems.items.length ? 'check-positions' : 'record-today') : 'nothing'),
    note: '本命令只判断与提醒，不生成也不写入任何预期；记录与回填仍走 stock record / stock verify。',
  };

  if (log && shouldRemindWithPositions) {
    result.logFile = appendLog({
      home,
      member,
      date: day,
      line: `- ${day} remind: recordedToday=${recordedToday} pendingDue=${due.length} overdue=${overdueRows.length} action=${result.nextAction} | ${message}`,
    });
  }

  return result;
}

module.exports = {
  LOOKBACK_DAYS,
  REASONS,
  buildReminder,
  logPath,
  beforeClose,
  shiftDate,
};
