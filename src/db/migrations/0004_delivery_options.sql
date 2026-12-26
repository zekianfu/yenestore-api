ALTER TABLE "shops" ADD COLUMN "free_delivery_above_santim" bigint;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "delivery_time_text" varchar(120);--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_free_delivery" CHECK ("shops"."free_delivery_above_santim" is null or "shops"."free_delivery_above_santim" > 0);