CREATE TABLE "saved_keys" (
	"shop_id" integer NOT NULL,
	"key" varchar(40) NOT NULL,
	"made_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_keys_shop_id_key_pk" PRIMARY KEY("shop_id","key")
);
--> statement-breakpoint
ALTER TABLE "money_entries" ADD COLUMN "cost_before" bigint;--> statement-breakpoint
ALTER TABLE "money_entries" ADD COLUMN "cost_after" bigint;--> statement-breakpoint
ALTER TABLE "saved_keys" ADD CONSTRAINT "saved_keys_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "saved_keys_created_idx" ON "saved_keys" USING btree ("created_at");