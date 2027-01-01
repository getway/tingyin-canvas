#!/usr/bin/env bash
# 听音画布 运维脚本
#
#   ./ops.sh start              启动服务
#   ./ops.sh stop               停止服务
#   ./ops.sh restart            重启服务
#   ./ops.sh status             查看状态
#   ./ops.sh update             拉取最新代码并重启（自动备份数据）
#   ./ops.sh listen local       切换为仅本机监听 127.0.0.1（默认，走平台端口映射）
#   ./ops.sh listen public      切换为 0.0.0.0 全网卡监听
#   ./ops.sh logs               实时查看日志
#
# 说明：进程命令行是相对路径 .venv/bin/python run.py，
#       统一按监听端口定位 PID，避免 pkill 匹配不到。

set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$APP_DIR/.env"
PY="$APP_DIR/.venv/bin/python"
LOG="/tmp/tingyin.log"
BACKUP_DIR="/root/tingyin-backups"

C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
info()  { echo "${C_GRN}[听音]${C_OFF} $*"; }
warn()  { echo "${C_YEL}[听音]${C_OFF} $*"; }
err()   { echo "${C_RED}[听音]${C_OFF} $*" >&2; }

# ---------- 配置读取 ----------
get_conf() {
  local key="$1" def="${2:-}"
  [ -f "$ENV_FILE" ] || { echo "$def"; return; }
  local v
  v="$(grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
  [ -z "$v" ] && v="$def"
  echo "$v"
}

set_conf() {
  local key="$1" val="$2"
  if grep -qE "^${key}=" "$ENV_FILE" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$ENV_FILE"
  else
    echo "${key}=${val}" >> "$ENV_FILE"
  fi
}

PORT="$(get_conf SIMPLE_PORT 3200)"
HOST_CFG="$(get_conf SIMPLE_HOST 127.0.0.1)"

# ---------- 进程定位 ----------
# 优先按端口找 PID，找不到再按命令行兜底
find_pids() {
  local pids=""
  pids="$(ss -tlnp 2>/dev/null | grep ":${PORT}\b" | grep -oP 'pid=\K[0-9]+' | sort -u || true)"
  if [ -z "$pids" ]; then
    pids="$(pgrep -f "[.]venv/bin/python run[.]py" 2>/dev/null || true)"
  fi
  echo "$pids"
}

is_running() { [ -n "$(find_pids)" ]; }

# ---------- 基础动作 ----------
do_stop() {
  local pids
  pids="$(find_pids)"
  if [ -z "$pids" ]; then
    warn "服务未在运行（端口 ${PORT} 无监听）"
    return 0
  fi
  info "停止进程: $pids"
  kill $pids 2>/dev/null || true
  local i
  for i in $(seq 1 15); do
    sleep 1
    [ -z "$(find_pids)" ] && { info "已停止"; return 0; }
  done
  warn "优雅停止超时，强制结束"
  kill -9 $(find_pids) 2>/dev/null || true
  sleep 1
  [ -z "$(find_pids)" ] && info "已强制停止" || err "仍有进程残留，请手动检查"
}

do_start() {
  if is_running; then
    warn "服务已在运行（PID $(find_pids | tr '\n' ' ')），跳过启动"
    return 0
  fi
  [ -x "$PY" ] || { err "虚拟环境缺失：$PY"; err "请先执行：cd $APP_DIR && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"; return 1; }
  info "启动中（监听 ${HOST_CFG}:${PORT}）"
  cd "$APP_DIR"
  nohup "$PY" run.py >> "$LOG" 2>&1 &
  local i code
  for i in $(seq 1 20); do
    sleep 1
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/" 2>/dev/null || echo 000)"
    # 判据是「HTTP 已经应答」，不是「回 200」：开了访问鉴权时 `/` 恒 401，只认 200
    # 会让开机自启每次都判「启动失败」；更糟的是那 20 次 401 会把本机来源打进
    # 429 锁（auth_guard 的失败节流，60 秒 10 次锁 300 秒）——用户开机第一眼是 429。
    case "$code" in
      2*|3*|4*)
        info "启动成功 PID=$(find_pids | tr '\n' ' ') HTTP=$code"
        return 0 ;;
    esac
  done
  err "启动失败或超时，最近日志："
  tail -20 "$LOG" >&2 || true
  return 1
}

do_status() {
  local pids code
  pids="$(find_pids)"
  echo "${C_DIM}------ 听音画布 状态 ------${C_OFF}"
  echo "目录    : $APP_DIR"
  echo "配置    : SIMPLE_HOST=${HOST_CFG}  SIMPLE_PORT=${PORT}"
  if [ -n "$pids" ]; then
    echo "进程    : ${C_GRN}运行中${C_OFF} ($(echo $pids | tr '\n' ' '))"
    ss -tlnp 2>/dev/null | grep ":${PORT}\b" || true
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${PORT}/" 2>/dev/null || echo 000)"
    echo "HTTP    : $code"
    ps -o pid,etime,rss,cmd -p $pids --no-headers 2>/dev/null || true
  else
    echo "进程    : ${C_RED}未运行${C_OFF}"
  fi
  echo "日志    : $LOG"
  echo "${C_DIM}----------------------------${C_OFF}"
}

# ---------- 数据备份 ----------
do_backup() {
  mkdir -p "$BACKUP_DIR"
  local ts files=()
  ts="$(date +%Y%m%d-%H%M%S)"
  cd "$APP_DIR"
  [ -d data ]   && files+=(data)
  [ -d assets ] && files+=(assets)
  if [ ${#files[@]} -eq 0 ]; then
    warn "未发现 data/ assets/，跳过备份"
    return 0
  fi
  local out="$BACKUP_DIR/data-${ts}.tar.gz"
  tar czf "$out" "${files[@]}" 2>/dev/null || { warn "备份失败（可能目录过大或权限不足），继续更新"; return 0; }
  info "已备份 → $out ($(du -h "$out" | cut -f1))"
  # 只保留最近 5 份
  ls -1t "$BACKUP_DIR"/data-*.tar.gz 2>/dev/null | tail -n +6 | while read -r f; do rm -f "$f"; done || true
}

# ---------- 更新 ----------
do_update() {
  cd "$APP_DIR"
  [ -d .git ] || { err "不是 git 仓库：$APP_DIR"; return 1; }

  local dirty
  dirty="$(git status --porcelain --untracked-files=no 2>/dev/null || true)"
  if [ -n "$dirty" ]; then
    err "工作区存在未提交改动，已中止以免丢失修改："
    echo "$dirty" >&2
    err "处理后再更新（git stash 或 git checkout -- <file>）"
    return 1
  fi

  info "[1/5] 拉取远端信息"
  git fetch --all --prune
  local behind
  behind="$(git rev-list --count HEAD..@{upstream} 2>/dev/null || echo 0)"
  if [ "$behind" = "0" ]; then
    info "已是最新（$(git log -1 --format='%h %s')），无需更新"
    do_status
    return 0
  fi
  info "发现 ${behind} 个新提交："
  git log HEAD..@{upstream} --oneline | head -20

  info "[2/5] 备份数据"
  do_backup

  local old_rev req_changed=0
  old_rev="$(git rev-parse HEAD)"
  git log "HEAD..@{upstream}" --name-only --format='' | grep -qE 'requirements(-lock)?\.txt' && req_changed=1 || true

  info "[3/5] 合并代码"
  if ! git pull --ff-only; then
    err "快进合并失败（本地与远端分叉），已中止，代码未变更"
    return 1
  fi

  info "[4/5] 依赖检查"
  if [ "$req_changed" = "1" ]; then
    info "requirements 有变更，重新安装依赖"
    "$APP_DIR/.venv/bin/pip" install -r requirements.txt || { err "依赖安装失败，可回滚：git reset --hard $old_rev"; return 1; }
  else
    info "依赖无变更，跳过"
  fi

  info "[5/5] 重启服务"
  do_stop
  do_start
  info "更新完成：$(git log -1 --format='%h %ad %s' --date=short)"
}

# ---------- 切换监听 ----------
do_listen() {
  local mode="${1:-}"
  case "$mode" in
    local)
      set_conf SIMPLE_HOST 127.0.0.1
      set_conf SIMPLE_ALLOW_REMOTE 0
      info "已切换为仅本机监听 127.0.0.1，公网访问已关闭"
      ;;
    public)
      set_conf SIMPLE_HOST 0.0.0.0
      set_conf SIMPLE_ALLOW_REMOTE 1
      warn "已切换为 0.0.0.0 全网卡监听并开启公网访问（应用无鉴权，请确认风险可控）"
      ;;
    *)
      err "用法: $0 listen local|public"
      err "  local  = 127.0.0.1 + 关闭公网（默认，仅本机可访问）"
      err "  public = 0.0.0.0 + 开启公网（无鉴权，慎用）"
      return 1
      ;;
  esac
  HOST_CFG="$(get_conf SIMPLE_HOST 127.0.0.1)"
  grep -E '^SIMPLE_(HOST|PORT|ALLOW_REMOTE)=' "$ENV_FILE" || true
  do_stop || true
  do_start
}

do_logs() {
  [ -f "$LOG" ] || { err "日志不存在：$LOG"; return 1; }
  exec tail -f "$LOG"
}

# 命令行管理账号：忘密码时唯一不丢数据的出路（实现在 app/cli_auth.py）。
do_cli_auth() {
  cd "$APP_DIR" || return 1
  exec "$PY" -m app.cli_auth "$@"
}

# ---------- 入口 ----------
case "${1:-}" in
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_stop; do_start ;;
  status)  do_status ;;
  update)  do_update ;;
  listen)  shift; do_listen "${1:-}" ;;
  logs)    do_logs ;;
  passwd)  shift; do_cli_auth passwd "$@" ;;
  auth)    shift; do_cli_auth "$@" ;;
  *)
    cat <<'USAGE'
听音画布 运维脚本

用法: ./ops.sh <命令>

命令:
  start              启动服务
  stop               停止服务
  restart            重启服务
  status             查看运行状态（进程 / 端口 / HTTP / 内存）
  update             更新到远端最新版并重启（自动备份 data/ assets/）
  listen local       切换为仅本机监听并关闭公网（默认推荐）
  listen public      切换为 0.0.0.0 并开启公网访问
  logs               实时查看日志
  passwd             改管理员账号/密码（忘密码时用；不带参数=交互输入）
  auth <子命令>      status 看状态 · off 关鉴权 · clear 清空全部凭据

示例:
  ./ops.sh update
  ./ops.sh listen local
  ./ops.sh passwd --user admin
USAGE
    exit 1
    ;;
esac
