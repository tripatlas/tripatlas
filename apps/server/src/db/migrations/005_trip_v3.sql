-- Trip v3：版本表保存 AI 作者态（Trip v3 JSON），data_json 仍保存编译后的只读渲染视图（TripData 兼容）。
ALTER TABLE itinerary_versions ADD COLUMN author_json TEXT;
-- 草稿：AI 草稿的 Trip v3 作者态（payload 仍是编译后的只读视图，评审页与 diff 零改动）。
ALTER TABLE drafts ADD COLUMN author_json TEXT;
-- 生成任务：token 用量与尝试记录（成本核算 / 参数调优）。
ALTER TABLE ai_generation_jobs ADD COLUMN usage_json TEXT;
ALTER TABLE ai_generation_jobs ADD COLUMN attempts_json TEXT;
