CREATE TYPE "public"."report_reason" AS ENUM('fake', 'misleading', 'scam', 'offensive', 'other');--> statement-breakpoint
CREATE TYPE "public"."report_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TABLE "reports" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "reports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"reporter_id" bigint NOT NULL,
	"shop_id" integer NOT NULL,
	"product_id" integer,
	"reason" "report_reason" NOT NULL,
	"note" varchar(500),
	"status" "report_status" DEFAULT 'open' NOT NULL,
	"outcome" varchar(300),
	"closed_by" bigint,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "platform_hidden_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "platform_hidden_reason" varchar(300);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "forgotten_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reports_open_product" ON "reports" USING btree ("reporter_id","product_id") WHERE "reports"."status" = 'open' and "reports"."product_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "reports_open_shop" ON "reports" USING btree ("reporter_id","shop_id") WHERE "reports"."status" = 'open' and "reports"."product_id" is null;--> statement-breakpoint
CREATE INDEX "reports_list_idx" ON "reports" USING btree ("status","id");