-- ============================================================================
-- 005_blob_uploads.sql — 同步 blob 本库上传登记
--
-- 方言中立：在 SQLite 与 PostgreSQL 上原样执行。
-- sync_blobs 仍是全局内容寻址物理存储（跨库按 sha256 去重）；
-- sync_blob_uploads 记录某个计划库已合法上传登记的 blob，附件 meta/引用只能指向
-- 本库已登记的 blob。历史引用按 sync_blob_refs 回填为对应库的登记。
-- ============================================================================

CREATE TABLE IF NOT EXISTS sync_blob_uploads (
  library_id TEXT NOT NULL REFERENCES plan_libraries(id),
  sha256 TEXT NOT NULL REFERENCES sync_blobs(sha256),
  byte_size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  uploaded_by_user_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (library_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_sync_blob_uploads_sha256 ON sync_blob_uploads (sha256);

INSERT INTO sync_blob_uploads (library_id, sha256, byte_size, mime_type, uploaded_by_user_id, created_at)
SELECT r.library_id, b.sha256, b.byte_size, b.mime_type, b.created_by_user_id, MIN(r.created_at)
  FROM sync_blob_refs r
  JOIN sync_blobs b ON b.sha256 = r.sha256
 GROUP BY r.library_id, b.sha256, b.byte_size, b.mime_type, b.created_by_user_id;
