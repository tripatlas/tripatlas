-- 草稿基准版本以 base_version_id 定位；数字版本号列仅保留用于展示与版本编号。
ALTER TABLE drafts RENAME COLUMN base_version_no TO version_no;
