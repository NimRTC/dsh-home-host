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

module.exports = { RESULTS, ATTRIBUTIONS, SETUPS, UNTAGGED_SETUP };
