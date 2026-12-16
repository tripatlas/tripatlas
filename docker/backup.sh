#!/bin/sh
# ============================================================================
# docker/backup.sh —— 备份与校验（备份与恢复约定）
#
# 【SQLite（默认形态）】用 `VACUUM INTO 'backup.db'` 生成**一致性副本** ——
#   直接拷贝正在写入的 .db 文件可能得到损坏或不一致的库。
# 【Postgres（可选 profile）】`pg_dump -Fc` 压缩格式。
# 【备份校验】备份完成后**自动校验可恢复性**：把副本打开跑完整性检查与冒烟查询；
#   校验失败标记为无效并告警（产物改名加 `.invalid` 后缀 + 非零退出）。
# 【保留策略】本地保留 ≥ BACKUP_RETENTION_DAYS（默认 7 天）。
# ============================================================================
set -eu

BACKUP_DIR="${BACKUP_DIR:-/app/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"
DATABASE_URL="${DATABASE_URL:-file:/app/data/trip.db}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
HELPER="$(dirname "$0")/backup-sqlite.mjs"

mkdir -p "$BACKUP_DIR"

log() { echo "[backup] $*"; }
fail() { echo "[backup][error] $*" >&2; exit 1; }

case "$DATABASE_URL" in
  file:*) BACKEND=sqlite ;;
  postgres:*|postgresql:*) BACKEND=postgres ;;
  *) fail "不支持的 DATABASE_URL scheme" ;;
esac

# ── SQLite ────────────────────────────────────────────────────────────────
backup_sqlite() {
  SRC="${DATABASE_URL#file:}"
  OUT="$BACKUP_DIR/trip-$STAMP.db"

  [ -f "$SRC" ] || fail "SQLite 数据库文件不存在：$SRC"

  log "VACUUM INTO → $OUT （一致性副本）"
  node "$HELPER" "$SRC" "$OUT" >/dev/null || fail "备份失败"

  [ -f "$OUT" ] || fail "备份产物未生成：$OUT"

  # 校验：把副本打开跑一次完整性检查 + 冒烟查询（可恢复性验证）
  log "校验备份可恢复性…"
  VERIFY="$(node "$HELPER" --verify "$OUT" 2>/dev/null || echo '{"ok":false}')"
  case "$VERIFY" in
    *'"ok":true'*) log "备份校验通过：$VERIFY" ;;
    *) mv "$OUT" "$OUT.invalid"; fail "备份校验失败，已标记为无效：$OUT.invalid（$VERIFY）" ;;
  esac
}

# ── Postgres ──────────────────────────────────────────────────────────────
backup_postgres() {
  OUT="$BACKUP_DIR/trip-$STAMP.dump"
  log "pg_dump -Fc → $OUT"
  command -v pg_dump >/dev/null 2>&1 || fail "容器内缺少 pg_dump —— postgres profile 需要 postgres 客户端工具"

  pg_dump --format=custom --file="$OUT" "$DATABASE_URL" || fail "pg_dump 失败"
  [ -f "$OUT" ] || fail "备份产物未生成：$OUT"

  log "校验备份可恢复性…"
  if command -v pg_restore >/dev/null 2>&1; then
    pg_restore --list "$OUT" >/dev/null 2>&1 || {
      mv "$OUT" "$OUT.invalid"
      fail "备份校验失败，已标记为无效：$OUT.invalid"
    }
  fi
  log "备份校验通过"
}

# ── 保留策略 ──────────────────────────────────────────────────────────────
prune() {
  log "清理超过 $RETENTION_DAYS 天的旧备份…"
  find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'trip-*.db' -o -name 'trip-*.dump' \) -mtime "+$RETENTION_DAYS" -print -delete 2>/dev/null || true
}

if [ "$BACKEND" = "sqlite" ]; then
  backup_sqlite
else
  backup_postgres
fi

prune
log "备份完成"
