SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "item_alerts" ADD COLUMN "watch_from" timestamp with time zone DEFAULT now() NOT NULL;
