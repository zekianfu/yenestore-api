ALTER TABLE "shops" ADD COLUMN "status_by" varchar(16);--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "status_note" varchar(300);--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_status_by" CHECK ("shops"."status_by" is null or "shops"."status_by" in ('owner', 'platform'));