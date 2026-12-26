SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "was_price_santim" bigint;--> statement-breakpoint
ALTER TABLE "variants" ADD CONSTRAINT "variants_was_price" CHECK ("variants"."was_price_santim" is null or "variants"."was_price_santim" > "variants"."price_santim");