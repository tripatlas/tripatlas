ALTER TABLE user_ai_configs ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'provider_default';
ALTER TABLE user_ai_configs ADD COLUMN max_tokens_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE user_ai_configs ADD COLUMN max_tokens INTEGER;
ALTER TABLE user_ai_configs ADD COLUMN timeout_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE user_ai_configs ADD COLUMN timeout_seconds INTEGER;

ALTER TABLE platform_ai_config ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'provider_default';
ALTER TABLE platform_ai_config ADD COLUMN max_tokens_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE platform_ai_config ADD COLUMN max_tokens INTEGER;
ALTER TABLE platform_ai_config ADD COLUMN timeout_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE platform_ai_config ADD COLUMN timeout_seconds INTEGER;
