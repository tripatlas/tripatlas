-- 平台生成：是否先提取地点清单并调用服务端地理编码，再把核实后的坐标交给模型生成完整行程。
ALTER TABLE platform_ai_settings ADD COLUMN geocode_during_generation INTEGER NOT NULL DEFAULT 0;
