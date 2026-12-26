#!/bin/sh
# ============================================================================
# docker/backup.sh —— 服务端一致性备份与校验
#
# 调用服务端内置备份 CLI（apps/server/dist/backup/cli.js）：
# - 数据库：SQLite 用 `VACUUM INTO`（一致性副本）；PostgreSQL 用 `pg_dump -Fc`；
# - 同时备份 uploads（票据 / blob 文件）、secrets（密钥）、实例控制元数据与 manifest；
# - 备份先写临时目录并校验缺失 / 大小 / 哈希 / 数据库完整性，通过后才发布为
#   `BACKUP_DIR/trip-<UTC 时间戳>/`；
# - 保留策略：本地保留 ≥ BACKUP_RETENTION_DAYS（默认 7 天），由 CLI 清理旧目录。
#
# 恢复请使用受控恢复 CLI（服务端停止后）：
#   node apps/server/dist/instance/recover-cli.js --backup <备份目录> --apply
# ============================================================================
set -eu
# 显式收紧备份目录/文件权限（目录 0700、文件 0600），不依赖默认 umask。
umask 077

BACKUP_DIR="${BACKUP_DIR:-/app/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"
DATA_DIR="${DATA_DIR:-/app/data}"

export BACKUP_DIR DATA_DIR
export BACKUP_RETENTION_DAYS="$RETENTION_DAYS"
export DATABASE_URL="${DATABASE_URL:-file:$DATA_DIR/trip.db}"

if [ -n "${BACKUP_CLI:-}" ]; then
  CLI="$BACKUP_CLI"
elif [ -f /app/apps/server/dist/backup/cli.js ]; then
  CLI=/app/apps/server/dist/backup/cli.js
elif [ -f "$(dirname "$0")/../apps/server/dist/backup/cli.js" ]; then
  CLI="$(dirname "$0")/../apps/server/dist/backup/cli.js"
else
  echo "[backup][error] 未找到服务端备份 CLI（apps/server/dist/backup/cli.js），请先构建服务端" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
exec node "$CLI" create
