-- 008: 首次绑定暂存 blob 元数据。暂存区内容在确认前对其他请求不可见；
-- 确认发布、取消或过期后清理。

CREATE TABLE IF NOT EXISTS sync_binding_staged_blobs (
  binding_session_id TEXT NOT NULL REFERENCES sync_binding_sessions(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (binding_session_id, sha256)
);

CREATE INDEX IF NOT EXISTS ix_sync_binding_staged_blobs_sha ON sync_binding_staged_blobs (sha256);
