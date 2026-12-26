'use strict';

// 固定枚举的家：账本写入、报表统计、薄壳提示都从这一份取，
// 避免三处各写一套导致「记录能写进去、统计却认不出来」。

/** 验收结果四值。 */
const RESULTS = ['命中', '部分命中', '未命中', '未验证'];

/** 五类归因（人工单选）。 */
const ATTRIBUTIONS = ['环境误判', '板块节奏错', '个股事件', '执行纪律', '纯随机噪声'];

/**
 * setup 类型（人工标签，用于按打法统计命中率）。
 * 老账本没有这一行，统计时归入 UNTAGGED_SETUP，不猜、不回填。
 */
const SETUPS = ['趋势跟随', '事件驱动', '超跌反弹', '板块轮动', '逆势防守'];

const UNTAGGED_SETUP = '未标注';

/**
 * 计划里「打算做什么」六值（人工单选）。
 * 没有这一行就无法判「按没按计划执行」——「不破 13.60 就持有」和「就加仓」
 * 执行起来完全不同。老条目没有这行 → null，统计归「未写动作」，不猜。
 */
const ACTIONS = ['买入', '加仓', '减仓', '清仓', '不动', '观察'];
const HOLD_ACTIONS = ['不动', '观察'];
const BUY_ACTIONS = ['买入', '加仓'];
const SELL_ACTIONS = ['减仓', '清仓'];

/**
 * 持仓性质：这笔仓打算怎么处理，决定「跌了怎么办」。
 * 同一只票可以同时有底仓（长线）和日内 T，性质是「这笔」的属性，不是整只票的属性。
 * 老条目没有这行 → null，不猜。
 */
const HOLD_KINDS = ['短线', '长线', '底仓做T'];
const SHORT_STOP_PCT = 0.04;

module.exports = {
  RESULTS,
  ATTRIBUTIONS,
  SETUPS,
  UNTAGGED_SETUP,
  ACTIONS,
  HOLD_ACTIONS,
  BUY_ACTIONS,
  SELL_ACTIONS,
  HOLD_KINDS,
  SHORT_STOP_PCT,
};
