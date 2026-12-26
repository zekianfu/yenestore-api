SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "buyer_received_at" timestamp with time zone;