#!/bin/sh
# ============================================================================
# docker/entrypoint.sh —— 容器启动流程（容器启动流程约定）
#
#   修正挂载目录属主 → 降权到 PUID:PGID → 等库 → 跑迁移 → 起服务
#
# 【为什么第一段是 root】bind mount 的宿主机目录属主未必是 uid 1000（Unraid 的
#   appdata 通常是 nobody:users）。镜像内非 root 进程改不了这类目录的属主，
#   首次生成密钥 / 建库时就会 EACCES。所以镜像以 root 启动，只在这里做两件事：
#   建目录 + 修正属主；随后立刻降权，**等待数据库 / 迁移 / 生成密钥之前**已经是非 root。
# 【为什么不靠环境变量注入密钥绕开】那是把一个权限问题伪装成配置问题：
#   数据库、上传、备份仍然要写挂载目录，下次还是同样的 EACCES。
# 【PUID/PGID】默认 1000:1000（镜像内 node 用户），必须为非 root 的有效 UID/GID；
#   Unraid / 群晖用户可设 99:100（nobody:users）并直接 bind mount。
# 【迁移失败即启动失败】迁移非零退出 → 容器退出（不写入半迁移状态、不接流量）。
# 【优雅停机】等待数据库与迁移期间由入口脚本转发 SIGTERM/SIGINT，收到信号即终止
#   当前阶段且不再继续后续步骤；服务启动用 `exec node …` 让 node 直接收到信号，
#   完成「停止接新请求 → 等在途请求 → 关连接池 → 退出」（优雅停机约定）。
# ============================================================================
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
DATA_DIR="${DATA_DIR:-/app/data}"
BACKUP_DIR="${BACKUP_DIR:-/app/backups}"

fail() { echo "[entrypoint][error] $*" >&2; exit 1; }

validate_id() {
  value="$1"
  name="$2"
  case "$value" in
    ''|*[!0-9]*) fail "$name 必须是非负整数，收到：$value" ;;
  esac
  [ "$value" -ge 1 ] && [ "$value" -le 65534 ] || fail "$name 必须在 1-65534 之间（禁止 root），收到：$value"
}

validate_dir() {
  dir="$1"
  name="$2"
  case "$dir" in
    /*) ;;
    *) fail "$name 必须是绝对路径，收到：$dir" ;;
  esac
  case "$dir" in
    */../*|*/..|*/./*|*/.) fail "$name 不得包含 . 或 .. 路径段：$dir" ;;
  esac
  trimmed="$(printf '%s' "$dir" | sed 's:/*$::')"
  case "$trimmed" in
    ''|'/app'|'/bin'|'/boot'|'/dev'|'/etc'|'/home'|'/lib'|'/lib64'|'/opt'|'/proc'|'/root'|'/run'|'/sbin'|'/srv'|'/sys'|'/tmp'|'/usr'|'/var')
      fail "$name 不能指向系统目录或 /app 根目录：$dir"
      ;;
  esac
}

validate_id "$PUID" PUID
validate_id "$PGID" PGID
validate_dir "$DATA_DIR" DATA_DIR
validate_dir "$BACKUP_DIR" BACKUP_DIR

# 以 root 启动时：修正目录属主，然后降权重入自己；非 root 分支才是真正的启动流程。
if [ "$(id -u)" -eq 0 ]; then
  for dir in "$DATA_DIR" "$BACKUP_DIR"; do
    mkdir -p "$dir" || fail "无法创建目录：$dir"
    current_owner="$(stat -c '%u:%g' "$dir" 2>/dev/null || true)"
    if [ "$current_owner" != "$PUID:$PGID" ]; then
      chown -R "$PUID:$PGID" "$dir" || fail "无法修正目录属主：$dir → $PUID:$PGID"
    fi
  done

  # 降权后的 HOME 不能是 root 的 /root；优先用目标 uid 在 passwd 里的家目录，否则 /tmp。
  target_home="$(getent passwd "$PUID" 2>/dev/null | cut -d: -f6 || true)"
  [ -n "$target_home" ] || target_home=/tmp
  echo "[entrypoint] 目录属主已设为 $PUID:$PGID，降权运行服务（uid=$PUID gid=$PGID）"
  exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups --no-new-privs \
    env HOME="$target_home" "$0" "$@"
fi

echo "[entrypoint] effective uid: $(id -u):$(id -g)"

child_pid=""
received_signal=""
signal_exit_code=0

forward_signal() {
  signal_exit_code="$2"
  if [ -n "$child_pid" ]; then
    received_signal="$1"
    echo "[entrypoint] received SIG$1, forwarding to pid $child_pid" >&2
    kill "-$1" "$child_pid" 2>/dev/null || true
  else
    # 阶段之间或即将 exec 服务前收到信号：直接退出，绝不继续启动后续阶段。
    echo "[entrypoint] received SIG$1 before server start, exiting" >&2
    exit "$signal_exit_code"
  fi
}

trap 'forward_signal TERM 143' TERM
trap 'forward_signal INT 130' INT

run_phase() {
  phase_label="$1"
  shift
  if [ -n "$received_signal" ]; then
    exit "$signal_exit_code"
  fi
  echo "[entrypoint] $phase_label"
  "$@" &
  child_pid=$!
  set +e
  wait "$child_pid"
  status=$?
  # 信号打断 wait 后子进程可能仍在清理；继续等待它真正退出，避免遗留孤儿进程。
  while kill -0 "$child_pid" 2>/dev/null; do
    wait "$child_pid"
    status=$?
  done
  set -e
  child_pid=""
  if [ -n "$received_signal" ]; then
    echo "[entrypoint] stopped during $phase_label (SIG$received_signal)" >&2
    exit "$signal_exit_code"
  fi
  return "$status"
}

run_phase "waiting for database..." node apps/server/dist/db/wait-for-db.js
run_phase "running migrations..." node apps/server/dist/db/migrate-cli.js

if [ -n "$received_signal" ]; then
  exit "$signal_exit_code"
fi
echo "[entrypoint] starting server..."
exec node apps/server/dist/index.js
