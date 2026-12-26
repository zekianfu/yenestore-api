ALTER TABLE "ads" ALTER COLUMN "days" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ads" ADD COLUMN "minutes" integer;--> statement-breakpoint
UPDATE "ads" SET "minutes" = "days" * 1440;--> statement-breakpoint
ALTER TABLE "ads" ALTER COLUMN "minutes" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "ads" ADD COLUMN "want_start_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ads" ADD COLUMN "start_told_at" timestamp with time zone;--> statement-breakpoint
UPDATE "ads" SET "start_told_at" = "starts_at" WHERE "status" = 'approved';--> statement-breakpoint
ALTER TABLE "ads" ADD CONSTRAINT "ads_minutes" CHECK ("ads"."minutes" between 15 and 129600);
