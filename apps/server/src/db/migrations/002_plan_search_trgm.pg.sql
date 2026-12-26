-- ============================================================================
-- 002_plan_search_trgm.pg.sql —— PostgreSQL 专属的模糊搜索索引
--
-- 文件名带 .pg.sql 后缀，迁移执行器只在 PostgreSQL 上执行它；SQLite 使用普通
-- LIKE 查询即可。索引基于已有列 search_text，与 001_init.sql 的表结构配套。
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS ix_plans_search_trgm
  ON plans USING gin (search_text gin_trgm_ops);

CREATE INDEX IF NOT EXISTS ix_users_search_trgm
  ON users USING gin (search_text gin_trgm_ops);
