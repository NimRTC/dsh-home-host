---
name: stock-reminder
description: 工作日盘后提醒：今天要不要复盘、该记还是该回填、哪几条已逾期。用户说「今天要复盘吗」「盘后提醒」「该回填什么了」时使用；调用 homehost stock remind 由 CLI 判断交易日与台账状态，只提醒不生成预期。
---

# 工作日盘后提醒

## 边界（硬约束）

- **只判断与提醒，不生成预期**。提醒里不许出现「建议关注某股」「帮你写一条预期」这类输出。
- 交易日、今天记没记、哪几条到期/逾期，**全部看 CLI 的结论**，不要凭日期自己推。
- 日历取不到就直说「无法判定」，**不要用「大概是交易日」糊过去**，也不要推定逾期。
- 只有 `stock record` / `stock verify` 能写台账；提醒本身不改任何东西（`--log` 只写一行日志）。

## 步骤

1. **先确认身份**：`homehost member whoami`；报 `no current member` 就让用户自己 `member login`。
2. **取判断结果**：

   ```
   homehost stock remind
   ```

   看这四个字段，别自己算：
   - `isTradingDay`（`null` = 日历取不到）
   - `recordedToday` / `remainingToday`（今天已记几条、还能记几条）
   - `pendingDue`、`overdue`（到期未回填、已逾期）
   - `nextAction`：`record-today` / `backfill-first` / `nothing`
3. **照实转述**，一句到三句：
   - `record-today` → 今天还没记，要不要现在走 `stock-record` 记一条
   - `backfill-first` → 先回填（`stock-verify`），再考虑新预期；列出的 `dueItems` / `overdueItems` 是 CLI 给的，不要增删
   - `nothing` → 今天没任务，说清原因（非交易日 / 没到收盘 / 已记且无待回填）
4. `overdueItems` 里有条目时，把 `daysAfter` 一起说（几天没回填），但**不要替用户猜结果**。

## 定时触发怎么接

提醒本身不负责定时。Windows 上用 `scripts/reminder-windows.ps1` 注册工作日 15:10 的计划任务：

```
pwsh -File scripts\reminder-windows.ps1 -Member <成员名> -DryRun   # 先看会注册什么（node 路径也在里面）
pwsh -File scripts\reminder-windows.ps1 -Member <成员名>           # 真注册
```

迁移到 Linux 后用 `scripts/reminder-linux.sh`（与 Windows 版同一口径，幂等写 crontab）：

```
./scripts/reminder-linux.sh --member <成员名> --dry-run   # 先看会写哪一行
./scripts/reminder-linux.sh --member <成员名>             # 真写入（重复执行也只有一行）
./scripts/reminder-linux.sh --member <成员名> --uninstall # 卸载
```

它会在两件事上直接拒绝，别绕过：node 在 `/tmp`、`/run` 这类临时目录里；系统时区不是 `+0800`
（cron 按系统时区解释 15:10，跑在 UTC 上会变成北京时间半夜提醒）。

非交易日 CLI 会安静退出，所以按「周一至周五」触发是安全的，不需要在定时器里再写一遍交易日判断。

## 失败处理

- `capability denied: commands "remind"` → 旧版 tenant.json，走 `homehost app upgrade stock` 干跑，
  用户确认后 `--confirm`。
- `calendarError` 非空 → 说明逾期与到期一栏不可用，只讲「今天记了没有」。
- `early: true` → 还没到收盘，提醒不提前发；不要手动催用户复盘。

## 不要做

- 不要在提醒里给买卖建议，也不要根据 `dueItems` 推断某条会命中。
- 不要因为「今天没记」就自动开写 draft；五要素必须问用户。
- 不要跨成员汇总或读别人台账。
