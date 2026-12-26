ALTER TABLE "shops" ADD COLUMN "hours_text" varchar(120);--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "policy_text" varchar(1500);--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "opened_at" timestamp with time zone;