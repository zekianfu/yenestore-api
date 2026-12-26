SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "alert_items" (
	"alert_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"qualifies" boolean NOT NULL,
	"in_stock" boolean NOT NULL,
	"price_santim" bigint,
	"reason" varchar(12) NOT NULL,
	"was_price_santim" bigint,
	"matched_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_items_alert_id_product_id_pk" PRIMARY KEY("alert_id","product_id")
);
--> statement-breakpoint
CREATE TABLE "item_alerts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "item_alerts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"label" varchar(60) NOT NULL,
	"words" varchar(60) NOT NULL,
	"max_price_santim" bigint,
	"shop_type" varchar(16),
	"area" varchar(80),
	"expires_at" timestamp with time zone NOT NULL,
	"expiry_asked_at" timestamp with time zone,
	"last_message_at" timestamp with time zone,
	"seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alert_items" ADD CONSTRAINT "alert_items_alert_id_item_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."item_alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_items" ADD CONSTRAINT "alert_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_alerts" ADD CONSTRAINT "item_alerts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_items_product_idx" ON "alert_items" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "item_alerts_user_idx" ON "item_alerts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "item_alerts_expires_idx" ON "item_alerts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "products_updated_idx" ON "products" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "variant_stock_updated_idx" ON "variant_stock" USING btree ("updated_at");