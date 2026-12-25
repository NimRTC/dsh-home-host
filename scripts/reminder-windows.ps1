# 工作日盘后提醒：把 `homehost stock remind` 挂到 Windows 计划任务。
#
# 设计上的克制：
# - 计划任务只负责「到点跑一条命令」，是不是交易日、今天记没记、哪几条该回填，
#   全部由 CLI 自己判断（同一份日历与台账口径）。非交易日 CLI 会安静退出，
#   所以这里按周一~周五触发是安全的，不需要在计划任务里再写一遍交易日逻辑。
# - 提醒**不生成也不写入任何预期**，只把「该做什么」说出来，附带 --log 留一行审计。
#
# 用法（PowerShell，仓库根目录执行）：
#   pwsh -File scripts\reminder-windows.ps1 -Member alice                  # 安装（默认 15:10）
#   pwsh -File scripts\reminder-windows.ps1 -Member alice -Time 15:30      # 换时间
#   pwsh -File scripts\reminder-windows.ps1 -Member alice -Home D:\data    # 指定数据根
#   pwsh -File scripts\reminder-windows.ps1 -Member alice -Uninstall       # 卸载
#   pwsh -File scripts\reminder-windows.ps1 -Member alice -DryRun          # 只看会注册什么

param(
  [Parameter(Mandatory = $true)][string]$Member,
  [string]$Home = "",
  [string]$Time = "15:10",
  [switch]$Uninstall,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$homehost = Join-Path $repo 'bin\homehost.js'
if (-not (Test-Path -LiteralPath $homehost)) {
  throw "找不到 $homehost：请在仓库里运行本脚本"
}

$taskName = "HomeHost Stock Remind ($Member)"

if ($Uninstall) {
  if ($DryRun) { "would unregister: $taskName"; return }
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  "已移除计划任务：$taskName"
  return
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw '找不到 node：提醒要跑 CLI，先装 Node 18+' }

$argLine = "`"$homehost`" stock remind --member $Member --log"
if ($Home) { $argLine += " --home `"$Home`"" }

if ($DryRun) {
  "task   : $taskName"
  "time   : 周一至周五 $Time"
  "run    : `"$node`" $argLine"
  "cwd    : $repo"
  return
}

$action = New-ScheduledTaskAction -Execute $node -Argument $argLine -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday, Tuesday, Wednesday, Thursday, Friday -At $Time
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Description "DSH home-host 股票复盘：工作日盘后提醒（只判断与提醒，不生成预期；非交易日自动安静）" `
  -Force | Out-Null

"已注册计划任务：$taskName"
"  触发：周一至周五 $Time（非交易日由 CLI 自己判断后安静退出）"
"  执行：`"$node`" $argLine"
"  日志：<数据根>\$Member\stock\reminders\YYYY-MM.log（只在真提醒时写一行）"
""
"想看它现在会说什么：node bin\homehost.js stock remind --member $Member"
