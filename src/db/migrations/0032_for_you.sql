CREATE TABLE "interest_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "interest_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"kind" varchar(8) NOT NULL,
	"shop_id" integer,
	"product_id" integer,
	"words" varchar(60),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "interest_events_kind" CHECK (kind in ('view', 'search'))
);
--> statement-breakpoint
CREATE TABLE "interest_hides" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "interest_hides_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"kind" varchar(8) NOT NULL,
	"shop_id" integer NOT NULL,
	"product_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "interest_hides_kind" CHECK ((kind = 'item' and product_id is not null) or (kind = 'shop' and product_id is null))
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "personalised" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "interest_cleared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "interest_events" ADD CONSTRAINT "interest_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interest_events" ADD CONSTRAINT "interest_events_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interest_events" ADD CONSTRAINT "interest_events_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interest_hides" ADD CONSTRAINT "interest_hides_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interest_hides" ADD CONSTRAINT "interest_hides_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interest_hides" ADD CONSTRAINT "interest_hides_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "interest_events_user_idx" ON "interest_events" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "interest_events_time_idx" ON "interest_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "interest_hides_user_idx" ON "interest_hides" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "interest_hides_time_idx" ON "interest_hides" USING btree ("created_at");