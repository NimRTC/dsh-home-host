#!/usr/bin/env bash
# 工作日盘后提醒：把 `homehost stock remind` 挂到 Linux 的 crontab。
#
# 与 scripts/reminder-windows.ps1 是同一件事的两种 OS 落地，口径必须一致：
# - 定时器只负责「到点跑一条命令」。是不是交易日、今天记没记、哪几条该回填，
#   全部由 CLI 自己判断（同一份日历与台账口径）。非交易日 CLI 安静退出，
#   所以这里按周一~周五触发是安全的，不需要在 cron 里再写一遍交易日逻辑。
# - 提醒**不生成也不写入任何预期**，只把「该做什么」说出来，附带 --log 留一行审计。
#
# 用法（仓库根目录执行）：
#   ./scripts/reminder-linux.sh --member alice                        # 安装（默认 15:10）
#   ./scripts/reminder-linux.sh --member alice --time 15:30           # 换时间
#   ./scripts/reminder-linux.sh --member alice --data-home /srv/dsh   # 指定数据根
#   ./scripts/reminder-linux.sh --member alice --node /usr/bin/node   # 指定解释器
#   ./scripts/reminder-linux.sh --member alice --dry-run              # 只看会写什么
#   ./scripts/reminder-linux.sh --member alice --uninstall            # 卸载
#
# 注意：cron 用的是**系统时区**，15:10 要在交易所时区（Asia/Shanghai）才是收盘后。
# 机器跑在 UTC 时本脚本会拒绝安装，除非显式加 --allow-foreign-tz。

set -euo pipefail

MEMBER=""
TIME="15:10"
DATA_HOME=""
NODE=""
UNINSTALL=0
DRY_RUN=0
ALLOW_FOREIGN_TZ=0
TAG="homehost-stock-remind"

usage() {
  sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --member) MEMBER="${2:-}"; shift 2 ;;
    --time) TIME="${2:-}"; shift 2 ;;
    --data-home) DATA_HOME="${2:-}"; shift 2 ;;
    --node) NODE="${2:-}"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --allow-foreign-tz) ALLOW_FOREIGN_TZ=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1（--help 看用法）" >&2; exit 2 ;;
  esac
done

if [ -z "$MEMBER" ]; then
  echo "缺少 --member <成员名>：提醒要按成员读台账，不能猜" >&2
  exit 2
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOMEHOST="$REPO/bin/homehost.js"
if [ ! -f "$HOMEHOST" ]; then
  echo "找不到 $HOMEHOST：请在仓库里运行本脚本" >&2
  exit 1
fi

if ! command -v crontab >/dev/null 2>&1; then
  echo "本机没有 crontab：装 cron（Debian/Ubuntu: apt install cron；RHEL: dnf install cronie）后再来" >&2
  exit 1
fi

# 已有的本成员任务行（含注释头），用于幂等替换 / 卸载
existing="$(crontab -l 2>/dev/null || true)"

drop_tagged() {
  printf '%s\n' "$existing" | grep -v "homehost-stock-remind:${MEMBER}" || true
}

if [ "$UNINSTALL" -eq 1 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "would remove lines tagged ${TAG}:${MEMBER} from crontab"
    exit 0
  fi
  drop_tagged | crontab -
  echo "已移除 crontab 任务：${TAG}:${MEMBER}"
  exit 0
fi

# node 必须挑一个「长期在那儿」的解释器：cron 起的进程环境极简（没有你的 shell 配置、
# PATH 往往只有 /usr/bin:/bin）。如果写成某个临时目录里的 node，下次清理就静默失败。
if [ -z "$NODE" ]; then
  for c in /usr/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null || true)"; do
    if [ -n "$c" ] && [ -x "$c" ]; then NODE="$c"; break; fi
  done
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo "找不到可执行的 node：提醒要跑 CLI，先装 Node 18+（或用 --node 指定路径）" >&2
  exit 1
fi
case "$NODE" in
  /tmp/*|/var/tmp/*|/run/*|/dev/shm/*)
    echo "node 路径在临时目录里，cron 到点会失效：$NODE" >&2
    echo "请用 --node 指定稳定路径（如 /usr/bin/node）" >&2
    exit 1 ;;
esac

# cron 用系统时区。跑在 UTC 上就等于把 15:10 当成 UTC 15:10（北京时间 23:10），
# 提醒会在半夜发出来——这种「看起来在跑其实错了」比不跑更坏，直接拦住。
# 判据用数值偏移（+0800），不只看 %Z 的名字：同样设成 Asia/Shanghai，
# 有的系统打印 CST，有的打印 +08，按名字判会误拦。
TZ_NAME="$(date +%Z)"
TZ_OFF="$(date +%z)"
if [ "$TZ_OFF" != "+0800" ] && [ "$ALLOW_FOREIGN_TZ" -eq 0 ]; then
  echo "系统时区是 $TZ_NAME ($TZ_OFF)，不是交易所时区（+0800 / Asia/Shanghai）。" >&2
  echo "cron 按系统时区解释 $TIME，会在错误的时间提醒。" >&2
  echo "先设时区（timedatectl set-timezone Asia/Shanghai），或确认无误后加 --allow-foreign-tz" >&2
  exit 1
fi

CMD="cd '$REPO' && '$NODE' '$HOMEHOST' stock remind --member '$MEMBER' --log"
if [ -n "$DATA_HOME" ]; then
  CMD="$CMD --home '$DATA_HOME'"
fi

HH="${TIME%%:*}"
MM="${TIME##*:}"
case "$HH$MM" in
  ''|*[!0-9]*) echo "--time 需要 HH:MM 形式，收到 $TIME" >&2; exit 2 ;;
esac
if [ "${#HH}" -gt 2 ] || [ "$HH" -gt 23 ] || [ "$MM" -gt 59 ]; then
  echo "--time 不是合法时刻：$TIME" >&2
  exit 2
fi
CRON_SPEC="$((10#$MM)) $((10#$HH)) * * 1-5"

LINE="$CRON_SPEC $CMD # ${TAG}:${MEMBER}"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "crontab line:"
  echo "  $LINE"
  echo "timezone   : $TZ_NAME"
  echo "node       : $NODE"
  echo "repo       : $REPO"
  [ -n "$DATA_HOME" ] && echo "data home  : $DATA_HOME"
  return 0 2>/dev/null || exit 0
fi

{ drop_tagged; printf '%s\n' "$LINE"; } | crontab -

echo "已写入 crontab 任务：${TAG}:${MEMBER}"
echo "  触发：周一至周五 $TIME（$TZ_NAME；非交易日由 CLI 自己判断后安静退出）"
echo "  执行：$CMD"
echo "  日志：<数据根>/$MEMBER/stock/reminders/YYYY-MM.log（只在真提醒时写一行，可由 cron 自身邮件/重定向另存）"
echo ""
echo "想看它现在会说什么：node bin/homehost.js stock remind --member $MEMBER"
