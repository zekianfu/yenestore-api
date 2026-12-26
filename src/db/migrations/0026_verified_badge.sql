CREATE TABLE "verify_requests" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "verify_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"requested_by" bigint,
	"status" varchar(12) DEFAULT 'pending' NOT NULL,
	"numbers" jsonb NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" bigint,
	"decision_note" varchar(500),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verify_requests_status" CHECK ("verify_requests"."status" in ('pending', 'approved', 'declined'))
);
--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "verify_warned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify_requests" ADD CONSTRAINT "verify_requests_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify_requests" ADD CONSTRAINT "verify_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify_requests" ADD CONSTRAINT "verify_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "verify_requests_one_pending" ON "verify_requests" USING btree ("shop_id") WHERE "verify_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "verify_requests_status_id" ON "verify_requests" USING btree ("status","id");