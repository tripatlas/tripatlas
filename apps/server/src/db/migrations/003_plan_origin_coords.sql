-- 计划出发地坐标（地理编码/离线行政区中心解析结果；JSON: {lat,lng,crs,precision}）
ALTER TABLE plans ADD COLUMN origin_coords_json TEXT;
