ALTER TABLE "repos" ADD COLUMN IF NOT EXISTS "draft_gated_review" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN IF NOT EXISTS "max_auto_rereviews" integer;
