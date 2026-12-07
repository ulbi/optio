CREATE TABLE IF NOT EXISTS "task_obligations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "child_ref" text NOT NULL,
  "state" text NOT NULL DEFAULT 'open',
  "opened_at" timestamptz NOT NULL DEFAULT now(),
  "closed_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_obligations_task_id_idx" ON "task_obligations" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_obligations_task_state_idx" ON "task_obligations" ("task_id", "state");
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "turns" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "tool_calls" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "subagent_forks" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "subagent_completions" integer NOT NULL DEFAULT 0;
