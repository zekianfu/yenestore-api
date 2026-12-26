SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "alert_items" ADD COLUMN "ever_listed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX "alert_items_owed_idx" ON "alert_items" USING btree ("alert_id","matched_at") WHERE "alert_items"."notified_at" is null;