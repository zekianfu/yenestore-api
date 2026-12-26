ALTER TYPE "public"."payment_kind" ADD VALUE 'ad';--> statement-breakpoint
CREATE TABLE "ad_seen" (
	"ad_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"day" varchar(10) NOT NULL,
	CONSTRAINT "ad_seen_ad_id_user_id_day_pk" PRIMARY KEY("ad_id","user_id","day")
);
--> statement-breakpoint
CREATE TABLE "ad_taps" (
	"ad_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"shop_id" integer,
	"tapped_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_taps_ad_id_user_id_pk" PRIMARY KEY("ad_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "ads" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ads_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"place" varchar(10) NOT NULL,
	"shop_id" integer,
	"product_id" integer,
	"sponsor" varchar(60),
	"link_url" varchar(200),
	"words" text[],
	"picture_key" varchar(120),
	"days" smallint NOT NULL,
	"price_santim" bigint DEFAULT 0 NOT NULL,
	"status" varchar(10) DEFAULT 'waiting' NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	"note" varchar(300),
	"seen" integer DEFAULT 0 NOT NULL,
	"tapped" integer DEFAULT 0 NOT NULL,
	"ordered" integer DEFAULT 0 NOT NULL,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ads_place" CHECK ("ads"."place" in ('banner', 'search', 'listing')),
	CONSTRAINT "ads_status" CHECK ("ads"."status" in ('waiting', 'approved', 'rejected', 'stopped')),
	CONSTRAINT "ads_days" CHECK ("ads"."days" between 1 and 90),
	CONSTRAINT "ads_price" CHECK ("ads"."price_santim" >= 0),
	CONSTRAINT "ads_banner_picture" CHECK ("ads"."place" <> 'banner' or "ads"."picture_key" is not null),
	CONSTRAINT "ads_search_words" CHECK ("ads"."place" <> 'search' or cardinality("ads"."words") between 1 and 5),
	CONSTRAINT "ads_no_shop_banner" CHECK ("ads"."shop_id" is not null or "ads"."place" = 'banner'),
	CONSTRAINT "ads_product_shop" CHECK ("ads"."product_id" is null or "ads"."shop_id" is not null),
	CONSTRAINT "ads_running_dates" CHECK ("ads"."status" <> 'approved' or ("ads"."starts_at" is not null and "ads"."ends_at" > "ads"."starts_at"))
);
--> statement-breakpoint
ALTER TABLE "payments" DROP CONSTRAINT "payments_kind_target";--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "ad_id" integer;--> statement-breakpoint
ALTER TABLE "ad_seen" ADD CONSTRAINT "ad_seen_ad_id_ads_id_fk" FOREIGN KEY ("ad_id") REFERENCES "public"."ads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_taps" ADD CONSTRAINT "ad_taps_ad_id_ads_id_fk" FOREIGN KEY ("ad_id") REFERENCES "public"."ads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ads" ADD CONSTRAINT "ads_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ads" ADD CONSTRAINT "ads_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ads" ADD CONSTRAINT "ads_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ads" ADD CONSTRAINT "ads_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ad_taps_user_idx" ON "ad_taps" USING btree ("user_id","shop_id","tapped_at");--> statement-breakpoint
CREATE INDEX "ads_shop_idx" ON "ads" USING btree ("shop_id","id");--> statement-breakpoint
CREATE INDEX "ads_status_idx" ON "ads" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "ads_live_idx" ON "ads" USING btree ("place","ends_at") WHERE "ads"."status" = 'approved';--> statement-breakpoint
CREATE INDEX "ads_picture_idx" ON "ads" USING btree ("picture_key");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_ad_id_ads_id_fk" FOREIGN KEY ("ad_id") REFERENCES "public"."ads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payments_ad_idx" ON "payments" USING btree ("ad_id");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_kind_target" CHECK (("payments"."kind" = 'opening' and "payments"."application_id" is not null) or ("payments"."kind" = 'plan' and "payments"."shop_id" is not null and "payments"."plan_id" is not null and "payments"."months" > 0) or ("payments"."kind"::text = 'ad' and "payments"."shop_id" is not null and "payments"."ad_id" is not null));