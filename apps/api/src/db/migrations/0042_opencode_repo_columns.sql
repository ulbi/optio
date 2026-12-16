-- Add OpenCode adapter columns to repos table (experimental)
ALTER TABLE "repos" ADD COLUMN IF NOT EXISTS "opencode_model" text;
ALTER TABLE "repos" ADD COLUMN IF NOT EXISTS "opencode_agent" text;
ALTER TABLE "repos" ADD COLUMN IF NOT EXISTS "opencode_provider" text;
