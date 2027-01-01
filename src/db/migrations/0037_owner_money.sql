CREATE TYPE "public"."credit_kind" AS ENUM('given', 'paid');--> statement-breakpoint
CREATE TYPE "public"."entry_category" AS ENUM('rent', 'salaries', 'riders', 'packaging', 'ads', 'phone', 'tax', 'other');--> statement-breakpoint
CREATE TYPE "public"."entry_kind" AS ENUM('expense', 'sale', 'stock');--> statement-breakpoint
CREATE TYPE "public"."paid_with" AS ENUM('cash', 'telebirr', 'bank');--> statement-breakpoint
CREATE TABLE "credit_moves" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "credit_moves_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"person_id" integer NOT NULL,
	"kind" "credit_kind" NOT NULL,
	"amount_santim" bigint NOT NULL,
	"day" date NOT NULL,
	"due_day" date,
	"paid_with" "paid_with",
	"sale_id" integer,
	"note" varchar(200),
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" bigint,
	CONSTRAINT "credit_moves_amount" CHECK ("credit_moves"."amount_santim" > 0),
	CONSTRAINT "credit_moves_paid" CHECK (("credit_moves"."kind" = 'paid') = ("credit_moves"."paid_with" is not null))
);
--> statement-breakpoint
CREATE TABLE "credit_people" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "credit_people_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"name" varchar(80) NOT NULL,
	"phone" varchar(20),
	"reminded_at" timestamp with time zone,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_people_shop_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
CREATE TABLE "day_closings" (
	"shop_id" integer NOT NULL,
	"day" date NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"opening_santim" bigint NOT NULL,
	"cash_orders_santim" bigint NOT NULL,
	"cash_sales_santim" bigint NOT NULL,
	"cash_credit_santim" bigint NOT NULL,
	"paid_out_santim" bigint NOT NULL,
	"expected_santim" bigint NOT NULL,
	"counted_santim" bigint NOT NULL,
	"note" varchar(200),
	"closed_by" bigint NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "day_closings_shop_id_day_pk" PRIMARY KEY("shop_id","day"),
	CONSTRAINT "day_closings_amounts" CHECK ("day_closings"."opening_santim" >= 0 and "day_closings"."counted_santim" >= 0),
	CONSTRAINT "day_closings_expected" CHECK ("day_closings"."expected_santim" = "day_closings"."opening_santim" + "day_closings"."cash_orders_santim" + "day_closings"."cash_sales_santim" + "day_closings"."cash_credit_santim" - "day_closings"."paid_out_santim")
);
--> statement-breakpoint
CREATE TABLE "entry_repeats" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "entry_repeats_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"category" "entry_category" NOT NULL,
	"amount_santim" bigint NOT NULL,
	"paid_with" "paid_with" NOT NULL,
	"note" varchar(200),
	"day_of_month" smallint NOT NULL,
	"next_day" date NOT NULL,
	"stopped_at" timestamp with time zone,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entry_repeats_shop_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "entry_repeats_values" CHECK ("entry_repeats"."amount_santim" > 0 and "entry_repeats"."day_of_month" between 1 and 31)
);
--> statement-breakpoint
CREATE TABLE "money_entries" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "money_entries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"kind" "entry_kind" NOT NULL,
	"category" "entry_category",
	"amount_santim" bigint NOT NULL,
	"day" date NOT NULL,
	"paid_with" "paid_with" NOT NULL,
	"note" varchar(200),
	"receipt_key" varchar(120),
	"repeat_id" integer,
	"variant_id" integer,
	"qty" integer,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" bigint,
	CONSTRAINT "money_entries_shop_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "money_entries_amount" CHECK ("money_entries"."amount_santim" > 0),
	CONSTRAINT "money_entries_category" CHECK (("money_entries"."kind" = 'expense') = ("money_entries"."category" is not null)),
	CONSTRAINT "money_entries_stock" CHECK (("money_entries"."variant_id" is null) = ("money_entries"."qty" is null) and ("money_entries"."qty" is null or "money_entries"."qty" > 0))
);
--> statement-breakpoint
CREATE TABLE "shop_money_settings" (
	"shop_id" integer PRIMARY KEY NOT NULL,
	"managers_see_profit" boolean DEFAULT false NOT NULL,
	"evening_summary" boolean DEFAULT true NOT NULL,
	"weekly_summary" boolean DEFAULT true NOT NULL,
	"low_stock_alerts" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop_sale_items" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "shop_sale_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"sale_id" integer NOT NULL,
	"variant_id" integer NOT NULL,
	"product_name" varchar(120) NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unit_price_santim" bigint NOT NULL,
	"unit_cost_santim" bigint,
	"qty" smallint NOT NULL,
	"line_total_santim" bigint NOT NULL,
	CONSTRAINT "shop_sale_items_amounts" CHECK ("shop_sale_items"."qty" > 0 and "shop_sale_items"."unit_price_santim" > 0 and "shop_sale_items"."line_total_santim" = "shop_sale_items"."unit_price_santim" * "shop_sale_items"."qty")
);
--> statement-breakpoint
CREATE TABLE "shop_sales" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "shop_sales_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"branch_id" integer NOT NULL,
	"day" date NOT NULL,
	"subtotal_santim" bigint NOT NULL,
	"discount_santim" bigint DEFAULT 0 NOT NULL,
	"total_santim" bigint NOT NULL,
	"cash_santim" bigint DEFAULT 0 NOT NULL,
	"telebirr_santim" bigint DEFAULT 0 NOT NULL,
	"credit_santim" bigint DEFAULT 0 NOT NULL,
	"person_id" integer,
	"client_key" varchar(40) NOT NULL,
	"sold_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" bigint,
	CONSTRAINT "shop_sales_shop_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "shop_sales_client_key" UNIQUE("shop_id","client_key"),
	CONSTRAINT "shop_sales_amounts" CHECK ("shop_sales"."discount_santim" >= 0 and "shop_sales"."cash_santim" >= 0 and "shop_sales"."telebirr_santim" >= 0 and "shop_sales"."credit_santim" >= 0
        and "shop_sales"."total_santim" > 0 and "shop_sales"."total_santim" = "shop_sales"."subtotal_santim" - "shop_sales"."discount_santim"
        and "shop_sales"."total_santim" = "shop_sales"."cash_santim" + "shop_sales"."telebirr_santim" + "shop_sales"."credit_santim"),
	CONSTRAINT "shop_sales_credit" CHECK (("shop_sales"."credit_santim" > 0) = ("shop_sales"."person_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "unit_cost_santim" bigint;--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "cost_santim" bigint;--> statement-breakpoint
ALTER TABLE "credit_moves" ADD CONSTRAINT "credit_moves_person_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."credit_people"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_moves" ADD CONSTRAINT "credit_moves_sale_fk" FOREIGN KEY ("shop_id","sale_id") REFERENCES "public"."shop_sales"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_people" ADD CONSTRAINT "credit_people_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_closings" ADD CONSTRAINT "day_closings_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entry_repeats" ADD CONSTRAINT "entry_repeats_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_entries" ADD CONSTRAINT "money_entries_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_entries" ADD CONSTRAINT "money_entries_repeat_fk" FOREIGN KEY ("shop_id","repeat_id") REFERENCES "public"."entry_repeats"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_entries" ADD CONSTRAINT "money_entries_variant_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variants"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_money_settings" ADD CONSTRAINT "shop_money_settings_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_sale_items" ADD CONSTRAINT "shop_sale_items_sale_fk" FOREIGN KEY ("shop_id","sale_id") REFERENCES "public"."shop_sales"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_sale_items" ADD CONSTRAINT "shop_sale_items_variant_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variants"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_sales" ADD CONSTRAINT "shop_sales_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_sales" ADD CONSTRAINT "shop_sales_branch_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branches"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_sales" ADD CONSTRAINT "shop_sales_person_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."credit_people"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credit_moves_person_idx" ON "credit_moves" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "credit_moves_shop_day_idx" ON "credit_moves" USING btree ("shop_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_people_phone_key" ON "credit_people" USING btree ("shop_id","phone");--> statement-breakpoint
CREATE INDEX "entry_repeats_due_idx" ON "entry_repeats" USING btree ("next_day") WHERE "entry_repeats"."stopped_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "money_entries_repeat_key" ON "money_entries" USING btree ("repeat_id","day");--> statement-breakpoint
CREATE INDEX "money_entries_shop_day_idx" ON "money_entries" USING btree ("shop_id","day");--> statement-breakpoint
CREATE INDEX "shop_sale_items_sale_idx" ON "shop_sale_items" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "shop_sale_items_variant_idx" ON "shop_sale_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "shop_sales_shop_day_idx" ON "shop_sales" USING btree ("shop_id","day");--> statement-breakpoint
ALTER TABLE "variants" ADD CONSTRAINT "variants_cost" CHECK ("variants"."cost_santim" is null or "variants"."cost_santim" >= 0);