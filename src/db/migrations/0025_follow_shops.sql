CREATE TABLE "shop_follow_state" (
	"shop_id" integer PRIMARY KEY NOT NULL,
	"open" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop_follows" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "shop_follows_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"new_items" boolean DEFAULT true NOT NULL,
	"discounts" boolean DEFAULT true NOT NULL,
	"reopen" boolean DEFAULT true NOT NULL,
	"posts" boolean DEFAULT true NOT NULL,
	"muted_until" timestamp with time zone,
	"news_sent_at" timestamp with time zone,
	"seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop_posts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "shop_posts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"author_id" bigint NOT NULL,
	"day" varchar(10) NOT NULL,
	"text" varchar(500) NOT NULL,
	"photo_key" varchar(120),
	"reached" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "follower_reach" integer;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "discount_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shop_follow_state" ADD CONSTRAINT "shop_follow_state_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_follows" ADD CONSTRAINT "shop_follows_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_follows" ADD CONSTRAINT "shop_follows_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_posts" ADD CONSTRAINT "shop_posts_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_posts" ADD CONSTRAINT "shop_posts_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shop_follows_one" ON "shop_follows" USING btree ("shop_id","user_id");--> statement-breakpoint
CREATE INDEX "shop_follows_user" ON "shop_follows" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_posts_one_a_day" ON "shop_posts" USING btree ("shop_id","day");--> statement-breakpoint
-- Items already on sale aren't "new" to anyone who follows later.
UPDATE "products" SET "published_at" = "created_at" WHERE "status" IN ('active', 'hidden') AND "published_at" IS NULL;
