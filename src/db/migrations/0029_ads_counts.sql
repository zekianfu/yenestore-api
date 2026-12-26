ALTER TABLE "ad_taps" ADD COLUMN "ordered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ads" ADD COLUMN "end_told_at" timestamp with time zone;