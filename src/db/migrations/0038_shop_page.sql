CREATE TABLE "discount_codes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "discount_codes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"code" varchar(16) NOT NULL,
	"percent" smallint,
	"amount_santim" bigint,
	"min_santim" bigint DEFAULT 0 NOT NULL,
	"ends_at" timestamp with time zone,
	"max_uses" integer,
	"once_per_buyer" boolean DEFAULT true NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"removed_at" timestamp with time zone,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discount_codes_shop_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "discount_codes_what" CHECK (("discount_codes"."percent" between 1 and 90 and "discount_codes"."amount_santim" is null) or ("discount_codes"."percent" is null and "discount_codes"."amount_santim" > 0)),
	CONSTRAINT "discount_codes_limits" CHECK ("discount_codes"."min_santim" >= 0 and ("discount_codes"."max_uses" is null or "discount_codes"."max_uses" > 0))
);
--> statement-breakpoint
CREATE TABLE "shop_pages" (
	"shop_id" integer PRIMARY KEY NOT NULL,
	"draft" jsonb NOT NULL,
	"live" jsonb,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_totals";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_santim" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_id" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_code" varchar(16);--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "owner_tools" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD CONSTRAINT "discount_codes_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_pages" ADD CONSTRAINT "shop_pages_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "discount_codes_code_key" ON "discount_codes" USING btree ("shop_id","code") WHERE "discount_codes"."removed_at" is null;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_discount_fk" FOREIGN KEY ("shop_id","discount_id") REFERENCES "public"."discount_codes"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "orders_discount_idx" ON "orders" USING btree ("shop_id","discount_id") WHERE "orders"."discount_id" is not null;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_totals" CHECK ("orders"."subtotal_santim" > 0 and "orders"."delivery_fee_santim" >= 0 and "orders"."discount_santim" >= 0 and "orders"."discount_santim" < "orders"."subtotal_santim" and "orders"."total_santim" = "orders"."subtotal_santim" - "orders"."discount_santim" + "orders"."delivery_fee_santim");