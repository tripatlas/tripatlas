-- ============================================================================
-- 006_archive_metadata.sql — 行程存档元数据（命名存档 / 自动存档）
--
-- 方言中立：与 001_init.sql 相同，在 SQLite 与 PostgreSQL 上原样执行。
-- - 存档复用 itinerary_versions 行：kind = 'snapshot'、version_no = NULL，
--   以 archive_kind 非空与当前内容/普通快照区分；不进版本列表与快照回收。
-- - archive_kind：named（命名存档，长期保留）| auto（自动存档，按条数与时间折叠）。
-- - archive_name：展示名（自动存档折叠名缺省取自触发原因）。
-- - archive_trigger：自动存档触发原因（draft_apply / archive_restore / …）；命名存档为空。
-- - 草稿的 updated_at / expires_at / reply 列已由 001 与 005 建立，无需重复添加。
-- ============================================================================

ALTER TABLE itinerary_versions ADD COLUMN archive_kind TEXT;
ALTER TABLE itinerary_versions ADD COLUMN archive_name TEXT;
ALTER TABLE itinerary_versions ADD COLUMN archive_trigger TEXT;

CREATE INDEX ix_itin_archive ON itinerary_versions(plan_id, archive_kind, created_at);
