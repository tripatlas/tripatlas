-- ============================================================================
-- 004_server_instance.sql —— 服务端实例身份镜像
--
-- 实例身份与单调 epoch 的真相源在数据库外的控制文件
-- （`DATA_DIR/instance-control.json`）；本表只保存一份带校验值的镜像，
-- 供启动比对、受控恢复计算 `max(控制值, DB 值, 备份值) + 1` 与审计留痕。
--
-- 方言中立：单行（id = 1），应用层写入；epoch 为整数；时间 ISO 8601 UTC 文本。
-- ============================================================================

CREATE TABLE IF NOT EXISTS server_instance_meta (
  id          INTEGER PRIMARY KEY,
  instance_id TEXT NOT NULL,
  epoch       INTEGER NOT NULL,
  checksum    TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
