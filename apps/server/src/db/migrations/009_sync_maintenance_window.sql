-- 回填与切换维护窗口：全局停写开关，单行状态由运维 CLI 设置并在回填完成后清除。
CREATE TABLE IF NOT EXISTS sync_maintenance_window (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  active      INTEGER NOT NULL DEFAULT 0,
  reason      TEXT,
  owner       TEXT,
  started_at  TEXT,
  ended_at    TEXT,
  updated_at  TEXT NOT NULL
);
