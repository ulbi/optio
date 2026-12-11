ALTER TABLE "pr_reviews" ADD COLUMN IF NOT EXISTS "failure_code" text;
--> statement-breakpoint
ALTER TABLE "pr_reviews" ADD COLUMN IF NOT EXISTS "relaunch_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "pr_reviews" ADD COLUMN IF NOT EXISTS "relaunch_not_before" timestamp with time zone;
