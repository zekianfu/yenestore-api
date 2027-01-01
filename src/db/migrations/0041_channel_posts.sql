-- Waits at most 10 seconds for a busy table, then fails whole (and is tried again), so orders never queue behind it.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
CREATE TABLE "channel_connects" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "channel_connects_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"kind" varchar(8) NOT NULL,
	"token" varchar(24) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"result" varchar(12),
	"channel_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_connects_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "channel_posts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "channel_posts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"channel_id" integer NOT NULL,
	"kind" varchar(10) NOT NULL,
	"status" varchar(8) DEFAULT 'queued' NOT NULL,
	"auto" boolean DEFAULT false NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"text" varchar(500),
	"photo_key" varchar(120),
	"discount_id" integer,
	"message_id" bigint,
	"has_photo" boolean DEFAULT false NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"sold_out" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"edits" smallint DEFAULT 0 NOT NULL,
	"created_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "channel_posts_shop_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "channel_posts_kind" CHECK ("channel_posts"."kind" in ('items', 'discounts', 'reopen', 'follow', 'own')),
	CONSTRAINT "channel_posts_status" CHECK ("channel_posts"."status" in ('waiting', 'queued', 'held', 'sent', 'skipped', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "channel_visits" (
	"post_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"shop_id" integer NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"followed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_visits_post_id_user_id_pk" PRIMARY KEY("post_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "shop_channels" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "shop_channels_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"chat_id" bigint NOT NULL,
	"kind" varchar(8) NOT NULL,
	"title" varchar(255) NOT NULL,
	"members" integer,
	"members_at" timestamp with time zone,
	"language" varchar(2) DEFAULT 'en' NOT NULL,
	"new_items" boolean DEFAULT false NOT NULL,
	"discounts" boolean DEFAULT false NOT NULL,
	"reopen" boolean DEFAULT false NOT NULL,
	"sold_out" boolean DEFAULT false NOT NULL,
	"ask_first" boolean DEFAULT false NOT NULL,
	"welcome" boolean DEFAULT false NOT NULL,
	"max_per_day" smallint DEFAULT 2 NOT NULL,
	"from_hour" smallint DEFAULT 8 NOT NULL,
	"to_hour" smallint DEFAULT 20 NOT NULL,
	"items_since" timestamp with time zone DEFAULT now() NOT NULL,
	"discounts_since" timestamp with time zone DEFAULT now() NOT NULL,
	"shop_open" boolean DEFAULT true NOT NULL,
	"can_post" boolean DEFAULT true NOT NULL,
	"can_pin" boolean DEFAULT false NOT NULL,
	"can_invite" boolean DEFAULT false NOT NULL,
	"lost_at" timestamp with time zone,
	"connected_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "shop_channels_shop_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "shop_channels_kind" CHECK ("shop_channels"."kind" in ('channel', 'group')),
	CONSTRAINT "shop_channels_language" CHECK ("shop_channels"."language" in ('en', 'am')),
	CONSTRAINT "shop_channels_limits" CHECK ("shop_channels"."max_per_day" between 1 and 10 and "shop_channels"."from_hour" between 0 and 23 and "shop_channels"."to_hour" between 1 and 24 and "shop_channels"."from_hour" < "shop_channels"."to_hour")
);
--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "followers_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "channel_post_id" integer;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "channel_posts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_connects" ADD CONSTRAINT "channel_connects_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_posts" ADD CONSTRAINT "channel_posts_channel_fk" FOREIGN KEY ("shop_id","channel_id") REFERENCES "public"."shop_channels"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_visits" ADD CONSTRAINT "channel_visits_post_id_channel_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."channel_posts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_channels" ADD CONSTRAINT "shop_channels_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_connects_user_idx" ON "channel_connects" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "channel_posts_channel_idx" ON "channel_posts" USING btree ("channel_id","id");--> statement-breakpoint
CREATE INDEX "channel_visits_user_idx" ON "channel_visits" USING btree ("user_id","shop_id","last_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_channels_chat_key" ON "shop_channels" USING btree ("chat_id") WHERE "shop_channels"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "orders_channel_post_idx" ON "orders" USING btree ("channel_post_id") WHERE "orders"."channel_post_id" is not null;--> statement-breakpoint
-- Plans that cost something include it; the super admin can change each plan.
UPDATE "plans" SET "channel_posts" = true WHERE "monthly_santim" > 0;
