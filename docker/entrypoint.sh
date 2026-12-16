#!/bin/sh
# ============================================================================
# docker/entrypoint.sh —— 容器启动流程（容器启动流程约定）
#
#   修正挂载目录属主 → 降权到 PUID:PGID → 等库 → 跑迁移 → 起服务
#
# 【为什么第一段是 root】bind mount 的宿主机目录属主未必是 uid 1000（Unraid 的
#   appdata 通常是 nobody:users）。镜像内非 root 进程改不了这类目录的属主，
#   首次生成密钥 / 建库时就会 EACCES。所以镜像以 root 启动，只在这里做两件事：
#   建目录 + chown；随后立刻降权，**等待数据库 / 迁移 / 生成密钥之前**已经是非 root。
# 【为什么不靠环境变量注入密钥绕开】那是把一个权限问题伪装成配置问题：
#   数据库、上传、备份仍然要写挂载目录，下次还是同样的 EACCES。
# 【PUID/PGID 默认 1000:1000】即镜像内的 node 用户，与旧版行为一致；
#   Unraid / 群晖用户设 99:100（nobody:users）即可直接 bind mount，无需 chown 宿主机。
# 【迁移失败即启动失败】迁移非零退出 → 容器退出（不写入半迁移状态、不接流量）。
# 【优雅停机】`exec node …` 让 node 成为 PID 1，直接收到 SIGTERM；
#   服务端自己完成「停止接新请求 → 等在途请求 → 关连接池 → 退出」（优雅停机约定）。
# ============================================================================
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
DATA_DIR="${DATA_DIR:-/app/data}"
BACKUP_DIR="${BACKUP_DIR:-/app/backups}"

fail() { echo "[entrypoint][error] $*" >&2; exit 1; }

case "$PUID" in
  ''|*[!0-9]*) fail "PUID 必须是非负整数，收到：$PUID" ;;
esac
case "$PGID" in
  ''|*[!0-9]*) fail "PGID 必须是非负整数，收到：$PGID" ;;
esac

# 以 root 启动时：修正目录属主，然后降权重入自己；非 root 分支才是真正的启动流程。
if [ "$(id -u)" -eq 0 ]; then
  for dir in "$DATA_DIR" "$BACKUP_DIR"; do
    mkdir -p "$dir" || fail "无法创建目录：$dir"
    chown -R "$PUID:$PGID" "$dir" || fail "无法修正目录属主：$dir → $PUID:$PGID"
  done

  if [ "$PUID" -eq 0 ] && [ "$PGID" -eq 0 ]; then
    echo "[entrypoint][warn] PUID=0 且 PGID=0：服务将以 root 运行（请确认这是有意的）" >&2
  else
    # 降权后的 HOME 不能是 root 的 /root；优先用目标 uid 在 passwd 里的家目录，否则 /tmp。
    target_home="$(getent passwd "$PUID" 2>/dev/null | cut -d: -f6 || true)"
    [ -n "$target_home" ] || target_home=/tmp
    echo "[entrypoint] 目录属主已设为 $PUID:$PGID，降权运行服务（uid=$PUID gid=$PGID）"
    exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups \
      env HOME="$target_home" "$0" "$@"
  fi
fi

echo "[entrypoint] effective uid: $(id -u):$(id -g)"
echo "[entrypoint] waiting for database..."
node apps/server/dist/db/wait-for-db.js

echo "[entrypoint] running migrations..."
node apps/server/dist/db/migrate-cli.js

echo "[entrypoint] starting server..."
exec node apps/server/dist/index.js
