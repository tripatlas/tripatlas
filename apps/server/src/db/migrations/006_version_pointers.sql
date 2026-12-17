-- 版本不可变改造（服务端）：
-- 1. 草稿以 base_version_id 精确指向基准版本（ID 为唯一事实）；base_version_no 仅作展示与历史兼容映射。
-- 2. 历史草稿按 (plan_id, base_version_no) 回填 base_version_id（同号多版本时优先未删除版本，再按 id 排序）。

ALTER TABLE drafts ADD COLUMN base_version_id TEXT;

UPDATE drafts
   SET base_version_id = (
         SELECT v.id
           FROM itinerary_versions v
          WHERE v.plan_id = drafts.plan_id
            AND v.version_no = drafts.base_version_no
          ORDER BY CASE WHEN v.deleted_at IS NULL THEN 0 ELSE 1 END, v.id ASC
          LIMIT 1
       )
 WHERE base_version_id IS NULL
   AND base_version_no > 0;

CREATE INDEX IF NOT EXISTS ix_drafts_base_version ON drafts (base_version_id);
