-- Waits at most 10 seconds for a busy table, then fails whole (and is tried again), so orders never queue behind it.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
CREATE TABLE "auctions" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "auctions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"public_id" varchar(10) NOT NULL,
	"shop_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"variant_id" integer NOT NULL,
	"first_santim" bigint NOT NULL,
	"step_santim" bigint NOT NULL,
	"reserve_santim" bigint,
	"buy_now_santim" bigint,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" varchar(8) DEFAULT 'open' NOT NULL,
	"price_santim" bigint,
	"leader_id" bigint,
	"bids" integer DEFAULT 0 NOT NULL,
	"opened" integer DEFAULT 0 NOT NULL,
	"winner_id" bigint,
	"win_santim" bigint,
	"win_until" timestamp with time zone,
	"offers" smallint DEFAULT 0 NOT NULL,
	"win_blocked_at" timestamp with time zone,
	"reminded_at" timestamp with time zone,
	"order_id" integer,
	"request_id" integer,
	"stop_reason" varchar(200),
	"stopped_by" varchar(8),
	"check_until" timestamp with time zone,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auctions_publicId_unique" UNIQUE("public_id"),
	CONSTRAINT "auctions_status" CHECK ("auctions"."status" in ('open', 'checking', 'won', 'sold', 'lapsed', 'unsold', 'stopped')),
	CONSTRAINT "auctions_prices" CHECK ("auctions"."first_santim" > 0 and "auctions"."step_santim" > 0 and ("auctions"."reserve_santim" is null or "auctions"."reserve_santim" >= "auctions"."first_santim") and ("auctions"."buy_now_santim" is null or "auctions"."buy_now_santim" > "auctions"."first_santim")),
	CONSTRAINT "auctions_time" CHECK ("auctions"."ends_at" > "auctions"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "bans" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "bans_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"user_id" bigint,
	"phone" varchar(16),
	"shop_id" integer,
	"areas" text[] NOT NULL,
	"reason" varchar(12) NOT NULL,
	"note" varchar(300),
	"created_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"until" timestamp with time zone,
	"lifted_at" timestamp with time zone,
	"lifted_by" bigint,
	"lift_note" varchar(300),
	"applied_at" timestamp with time zone,
	"forgotten_at" timestamp with time zone,
	CONSTRAINT "bans_target" CHECK (("bans"."shop_id" is null) <> ("bans"."user_id" is null and "bans"."phone" is null)),
	CONSTRAINT "bans_areas" CHECK (cardinality("bans"."areas") > 0),
	CONSTRAINT "bans_reason" CHECK ("bans"."reason" in ('no_buy', 'cheating', 'other'))
);
--> statement-breakpoint
CREATE TABLE "bid_limits" (
	"auction_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"max_santim" bigint NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bid_limits_auction_id_user_id_pk" PRIMARY KEY("auction_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "bids" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "bids_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"auction_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"amount_santim" bigint NOT NULL,
	"auto" boolean DEFAULT false NOT NULL,
	"removed_at" timestamp with time zone,
	"passed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bids_amount" CHECK ("bids"."amount_santim" > 0)
);
--> statement-breakpoint
CREATE TABLE "cheat_flags" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cheat_flags_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"area" varchar(8) NOT NULL,
	"kind" varchar(24) NOT NULL,
	"about" varchar(32) NOT NULL,
	"user_id" bigint,
	"shop_id" integer,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" varchar(8) DEFAULT 'open' NOT NULL,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cheat_flags_status" CHECK ("cheat_flags"."status" in ('open', 'fine', 'acted'))
);
--> statement-breakpoint
CREATE TABLE "deal_days" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "deal_days_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name_en" varchar(40) NOT NULL,
	"name_am" varchar(40) NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"min_percent" smallint NOT NULL,
	"max_items" smallint NOT NULL,
	"top_santim" bigint DEFAULT 0 NOT NULL,
	"top_places" smallint DEFAULT 4 NOT NULL,
	"tell" boolean DEFAULT false NOT NULL,
	"told_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deal_days_time" CHECK ("deal_days"."ends_at" > "deal_days"."starts_at"),
	CONSTRAINT "deal_days_rules" CHECK ("deal_days"."min_percent" between 5 and 90 and "deal_days"."max_items" between 1 and 100 and "deal_days"."top_santim" >= 0 and "deal_days"."top_places" between 0 and 20)
);
--> statement-breakpoint
CREATE TABLE "deal_items" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "deal_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"deal_id" integer NOT NULL,
	"shop_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"status" varchar(10) DEFAULT 'waiting' NOT NULL,
	"note" varchar(300),
	"sent_by" bigint NOT NULL,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	"top" boolean DEFAULT false NOT NULL,
	"top_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deal_items_status" CHECK ("deal_items"."status" in ('waiting', 'approved', 'declined', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "deal_prices" (
	"deal_item_id" integer NOT NULL,
	"shop_id" integer NOT NULL,
	"variant_id" integer NOT NULL,
	"price_santim" bigint NOT NULL,
	"from_santim" bigint NOT NULL,
	CONSTRAINT "deal_prices_deal_item_id_variant_id_pk" PRIMARY KEY("deal_item_id","variant_id"),
	CONSTRAINT "deal_prices_lower" CHECK ("deal_prices"."price_santim" > 0 and "deal_prices"."price_santim" < "deal_prices"."from_santim")
);
--> statement-breakpoint
CREATE TABLE "deal_reminders" (
	"deal_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deal_reminders_deal_id_user_id_pk" PRIMARY KEY("deal_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "group_members" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "group_members_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"group_id" integer NOT NULL,
	"shop_id" integer NOT NULL,
	"user_id" bigint NOT NULL,
	"phone" varchar(16),
	"variant_id" integer NOT NULL,
	"unit_santim" bigint NOT NULL,
	"normal_santim" bigint NOT NULL,
	"fulfilment" varchar(8) NOT NULL,
	"zone_id" integer,
	"address" varchar(300),
	"note" varchar(500),
	"status" varchar(8) DEFAULT 'in' NOT NULL,
	"order_id" integer,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_members_status" CHECK ("group_members"."status" in ('in', 'ordering', 'ordered', 'failed', 'out'))
);
--> statement-breakpoint
CREATE TABLE "group_offers" (
	"product_id" integer PRIMARY KEY NOT NULL,
	"shop_id" integer NOT NULL,
	"off_santim" bigint NOT NULL,
	"people" smallint NOT NULL,
	"hours" smallint NOT NULL,
	"near" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_offers_rules" CHECK ("group_offers"."off_santim" > 0 and "group_offers"."people" between 2 and 20 and "group_offers"."hours" between 6 and 72)
);
--> statement-breakpoint
CREATE TABLE "groups" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "groups_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"public_id" varchar(10) NOT NULL,
	"shop_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"off_santim" bigint NOT NULL,
	"people" smallint NOT NULL,
	"near" boolean NOT NULL,
	"starter_id" bigint NOT NULL,
	"status" varchar(8) DEFAULT 'open' NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "groups_publicId_unique" UNIQUE("public_id"),
	CONSTRAINT "groups_status" CHECK ("groups"."status" in ('open', 'full', 'failed', 'stopped'))
);
--> statement-breakpoint
CREATE TABLE "post_batches" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "post_batches_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"chat_id" bigint NOT NULL,
	"user_id" bigint,
	"channel_id" integer,
	"shop_id" integer,
	"status" varchar(8) DEFAULT 'open' NOT NULL,
	"known" integer DEFAULT 0 NOT NULL,
	"ours" integer DEFAULT 0 NOT NULL,
	"nothing" integer DEFAULT 0 NOT NULL,
	"over" integer DEFAULT 0 NOT NULL,
	"tries" smallint DEFAULT 0 NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_batches_status" CHECK ("post_batches"."status" in ('open', 'asking', 'reading', 'done'))
);
--> statement-breakpoint
CREATE TABLE "post_items" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "post_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"batch_id" integer,
	"user_id" bigint,
	"origin_chat" bigint,
	"posted_at" timestamp with time zone,
	"words" varchar(4096) DEFAULT '' NOT NULL,
	"marks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"name" varchar(120) DEFAULT '' NOT NULL,
	"price_santim" bigint,
	"unsure" boolean DEFAULT false NOT NULL,
	"sizes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"category_id" integer,
	"photos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pieces" integer,
	"same_as" varchar(120),
	"checked" boolean DEFAULT false NOT NULL,
	"status" varchar(8) DEFAULT 'waiting' NOT NULL,
	"product_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_items_status" CHECK ("post_items"."status" in ('waiting', 'done', 'skipped')),
	CONSTRAINT "post_items_price" CHECK ("post_items"."price_santim" is null or "post_items"."price_santim" > 0),
	CONSTRAINT "post_items_pieces" CHECK ("post_items"."pieces" is null or "post_items"."pieces" >= 0)
);
--> statement-breakpoint
CREATE TABLE "post_messages" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "post_messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"batch_id" integer NOT NULL,
	"chat_id" bigint NOT NULL,
	"message_id" integer NOT NULL,
	"album_id" varchar(40),
	"origin_chat" bigint,
	"origin_message" integer,
	"posted_at" timestamp with time zone NOT NULL,
	"words" varchar(4096),
	"struck" jsonb,
	"file_id" varchar(255),
	"file_uid" varchar(64),
	"ours" boolean DEFAULT false NOT NULL,
	"read" boolean DEFAULT false NOT NULL,
	"item_id" integer
);
--> statement-breakpoint
CREATE TABLE "price_history" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "price_history_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"variant_id" integer NOT NULL,
	"price_santim" bigint NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_looks" (
	"product_id" integer PRIMARY KEY NOT NULL,
	"shop_id" integer NOT NULL,
	"photo" text NOT NULL,
	"numbers" "bytea",
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "strikes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "strikes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"phone" varchar(16),
	"shop_id" integer NOT NULL,
	"about" varchar(32) NOT NULL,
	"status" varchar(10) NOT NULL,
	"why" varchar(16) NOT NULL,
	"ban_id" integer,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "strikes_status" CHECK ("strikes"."status" in ('counts', 'waiting', 'dismissed'))
);
--> statement-breakpoint
CREATE TABLE "wholesale" (
	"product_id" integer PRIMARY KEY NOT NULL,
	"shop_id" integer NOT NULL,
	"steps" jsonb NOT NULL,
	"together" boolean DEFAULT true NOT NULL,
	"only" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "channel_posts" DROP CONSTRAINT "channel_posts_kind";--> statement-breakpoint
ALTER TABLE "channel_posts" ADD COLUMN "auction_id" integer;--> statement-breakpoint
ALTER TABLE "channel_posts" ADD COLUMN "shown" varchar(60);--> statement-breakpoint
ALTER TABLE "channel_posts" ADD COLUMN "shown_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "normal_price_santim" bigint;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "price_kind" varchar(10);--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "deal_item_id" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "source" varchar(8) DEFAULT 'cart' NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "tools" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_channels" ADD COLUMN "read_posts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_channels" ADD COLUMN "read_ask_first" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_channels" ADD COLUMN "read_pieces" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "variant_stock" ADD COLUMN "set_aside" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_leader_id_users_id_fk" FOREIGN KEY ("leader_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_winner_id_users_id_fk" FOREIGN KEY ("winner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_variant_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variants"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_lifted_by_users_id_fk" FOREIGN KEY ("lifted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_limits" ADD CONSTRAINT "bid_limits_auction_id_auctions_id_fk" FOREIGN KEY ("auction_id") REFERENCES "public"."auctions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_limits" ADD CONSTRAINT "bid_limits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bids" ADD CONSTRAINT "bids_auction_id_auctions_id_fk" FOREIGN KEY ("auction_id") REFERENCES "public"."auctions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bids" ADD CONSTRAINT "bids_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cheat_flags" ADD CONSTRAINT "cheat_flags_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cheat_flags" ADD CONSTRAINT "cheat_flags_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cheat_flags" ADD CONSTRAINT "cheat_flags_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_days" ADD CONSTRAINT "deal_days_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_items" ADD CONSTRAINT "deal_items_deal_id_deal_days_id_fk" FOREIGN KEY ("deal_id") REFERENCES "public"."deal_days"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_items" ADD CONSTRAINT "deal_items_sent_by_users_id_fk" FOREIGN KEY ("sent_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_items" ADD CONSTRAINT "deal_items_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_items" ADD CONSTRAINT "deal_items_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_prices" ADD CONSTRAINT "deal_prices_deal_item_id_deal_items_id_fk" FOREIGN KEY ("deal_item_id") REFERENCES "public"."deal_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_prices" ADD CONSTRAINT "deal_prices_variant_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variants"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_reminders" ADD CONSTRAINT "deal_reminders_deal_id_deal_days_id_fk" FOREIGN KEY ("deal_id") REFERENCES "public"."deal_days"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deal_reminders" ADD CONSTRAINT "deal_reminders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_members" ADD CONSTRAINT "group_members_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_members" ADD CONSTRAINT "group_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_members" ADD CONSTRAINT "group_members_variant_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variants"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_offers" ADD CONSTRAINT "group_offers_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_starter_id_users_id_fk" FOREIGN KEY ("starter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_batches" ADD CONSTRAINT "post_batches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_batches" ADD CONSTRAINT "post_batches_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_items" ADD CONSTRAINT "post_items_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_items" ADD CONSTRAINT "post_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_items" ADD CONSTRAINT "post_items_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_messages" ADD CONSTRAINT "post_messages_batch_id_post_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."post_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_messages" ADD CONSTRAINT "post_messages_item_id_post_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."post_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_history" ADD CONSTRAINT "price_history_variant_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variants"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_looks" ADD CONSTRAINT "product_looks_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_ban_id_bans_id_fk" FOREIGN KEY ("ban_id") REFERENCES "public"."bans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale" ADD CONSTRAINT "wholesale_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auctions_shop_idx" ON "auctions" USING btree ("shop_id","id");--> statement-breakpoint
CREATE INDEX "auctions_due_idx" ON "auctions" USING btree ("status","ends_at");--> statement-breakpoint
CREATE INDEX "auctions_winner_idx" ON "auctions" USING btree ("winner_id");--> statement-breakpoint
CREATE INDEX "auctions_product_idx" ON "auctions" USING btree ("product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auctions_one_open" ON "auctions" USING btree ("variant_id") WHERE "auctions"."status" in ('open', 'checking', 'won', 'lapsed');--> statement-breakpoint
CREATE INDEX "bans_user_idx" ON "bans" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "bans_phone_idx" ON "bans" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "bans_shop_idx" ON "bans" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "bans_to_apply_idx" ON "bans" USING btree ("id") WHERE "bans"."applied_at" is null;--> statement-breakpoint
CREATE INDEX "bid_limits_user_idx" ON "bid_limits" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "bids_auction_idx" ON "bids" USING btree ("auction_id","id");--> statement-breakpoint
CREATE INDEX "bids_user_idx" ON "bids" USING btree ("user_id","auction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cheat_flags_once" ON "cheat_flags" USING btree ("kind","about",coalesce("user_id", 0));--> statement-breakpoint
CREATE INDEX "cheat_flags_open_idx" ON "cheat_flags" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "cheat_flags_about_idx" ON "cheat_flags" USING btree ("about");--> statement-breakpoint
CREATE INDEX "cheat_flags_user_idx" ON "cheat_flags" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "cheat_flags_shop_idx" ON "cheat_flags" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "deal_days_ends_idx" ON "deal_days" USING btree ("ends_at");--> statement-breakpoint
CREATE UNIQUE INDEX "deal_items_once" ON "deal_items" USING btree ("deal_id","product_id");--> statement-breakpoint
CREATE INDEX "deal_items_shop_idx" ON "deal_items" USING btree ("shop_id","deal_id");--> statement-breakpoint
CREATE INDEX "deal_items_status_idx" ON "deal_items" USING btree ("deal_id","status");--> statement-breakpoint
CREATE INDEX "deal_prices_variant_idx" ON "deal_prices" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "deal_reminders_user_idx" ON "deal_reminders" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "group_members_once" ON "group_members" USING btree ("group_id","user_id") WHERE "group_members"."status" <> 'out';--> statement-breakpoint
CREATE UNIQUE INDEX "group_members_phone_once" ON "group_members" USING btree ("group_id","phone") WHERE "group_members"."status" <> 'out';--> statement-breakpoint
CREATE INDEX "group_members_user_idx" ON "group_members" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "group_members_ordering_idx" ON "group_members" USING btree ("id") WHERE "group_members"."status" = 'ordering';--> statement-breakpoint
CREATE INDEX "group_offers_shop_idx" ON "group_offers" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "groups_due_idx" ON "groups" USING btree ("status","ends_at");--> statement-breakpoint
CREATE INDEX "groups_product_idx" ON "groups" USING btree ("product_id","status");--> statement-breakpoint
CREATE INDEX "groups_shop_idx" ON "groups" USING btree ("shop_id","id");--> statement-breakpoint
CREATE INDEX "groups_starter_idx" ON "groups" USING btree ("starter_id");--> statement-breakpoint
CREATE UNIQUE INDEX "post_batches_open_key" ON "post_batches" USING btree ("chat_id") WHERE "post_batches"."status" = 'open';--> statement-breakpoint
CREATE INDEX "post_batches_due_idx" ON "post_batches" USING btree ("status","last_at") WHERE "post_batches"."status" <> 'done';--> statement-breakpoint
CREATE INDEX "post_batches_user_idx" ON "post_batches" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "post_batches_shop_idx" ON "post_batches" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "post_items_shop_idx" ON "post_items" USING btree ("shop_id","status","id");--> statement-breakpoint
CREATE INDEX "post_items_batch_idx" ON "post_items" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "post_items_product_idx" ON "post_items" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "post_items_user_idx" ON "post_items" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "post_messages_once" ON "post_messages" USING btree ("chat_id","message_id");--> statement-breakpoint
CREATE INDEX "post_messages_batch_idx" ON "post_messages" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "post_messages_origin_idx" ON "post_messages" USING btree ("origin_chat","origin_message");--> statement-breakpoint
CREATE INDEX "post_messages_album_idx" ON "post_messages" USING btree ("chat_id","album_id");--> statement-breakpoint
CREATE INDEX "post_messages_file_idx" ON "post_messages" USING btree ("file_uid");--> statement-breakpoint
CREATE INDEX "post_messages_item_idx" ON "post_messages" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "price_history_variant_idx" ON "price_history" USING btree ("variant_id","at");--> statement-breakpoint
CREATE INDEX "product_looks_shop_idx" ON "product_looks" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "product_looks_updated_idx" ON "product_looks" USING btree ("updated_at","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "strikes_once" ON "strikes" USING btree ("user_id","about");--> statement-breakpoint
CREATE INDEX "strikes_phone_idx" ON "strikes" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "strikes_status_idx" ON "strikes" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "strikes_shop_idx" ON "strikes" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "wholesale_shop_idx" ON "wholesale" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "order_items_deal_idx" ON "order_items" USING btree ("deal_item_id") WHERE "order_items"."deal_item_id" is not null;--> statement-breakpoint
ALTER TABLE "channel_posts" ADD CONSTRAINT "channel_posts_kind" CHECK ("channel_posts"."kind" in ('items', 'discounts', 'reopen', 'follow', 'own', 'auction'));--> statement-breakpoint
ALTER TABLE "variant_stock" ADD CONSTRAINT "variant_stock_set_aside" CHECK ("variant_stock"."set_aside" >= 0);--> statement-breakpoint
-- Plans that cost something include the new paid tools; the super admin can change each plan.
UPDATE "plans" SET "tools" = '{group,deals,earn,wholesale,auction}' WHERE "monthly_santim" > 0;--> statement-breakpoint
-- Every price from now on, and the one each version has today.
CREATE FUNCTION keep_variant_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO price_history (shop_id, variant_id, price_santim) VALUES (NEW.shop_id, NEW.id, NEW.price_santim);
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER variants_price_kept_new AFTER INSERT ON "variants" FOR EACH ROW EXECUTE FUNCTION keep_variant_price();--> statement-breakpoint
CREATE TRIGGER variants_price_kept_change AFTER UPDATE OF "price_santim" ON "variants" FOR EACH ROW WHEN (OLD.price_santim IS DISTINCT FROM NEW.price_santim) EXECUTE FUNCTION keep_variant_price();--> statement-breakpoint
INSERT INTO "price_history" ("shop_id", "variant_id", "price_santim") SELECT "shop_id", "id", "price_santim" FROM "variants";
