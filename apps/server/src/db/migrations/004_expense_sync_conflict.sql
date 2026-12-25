-- ============================================================================
-- 004_expense_sync_conflict.sql — 账单并发冲突读模型隔离
--
-- 方言中立：在 SQLite 与 PostgreSQL 上原样执行。
-- 账单 revision / lifecycle 并发冲突未解决时 sync_conflict = 1：
-- 保留最近一次物化内容用于冲突对照，但列表 / 汇总 / 结算排除；显式解决后物化清零恢复。
-- ============================================================================

ALTER TABLE expenses ADD COLUMN sync_conflict INTEGER NOT NULL DEFAULT 0;
