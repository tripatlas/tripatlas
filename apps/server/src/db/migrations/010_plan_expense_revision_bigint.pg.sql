-- 投影 revision 为 52 位确定性哈希（JS 安全整数）：SQLite INTEGER 为 64 位，
-- PostgreSQL INTEGER 仅 32 位，需改为 BIGINT 才能保存 plans / expenses 投影修订号。
ALTER TABLE plans ALTER COLUMN revision TYPE BIGINT;
ALTER TABLE expenses ALTER COLUMN revision TYPE BIGINT;
