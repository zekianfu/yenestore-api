-- Waits at most 10 seconds for a busy table, then fails whole (and is tried again), so orders never queue behind it.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
ALTER TYPE "public"."payment_kind" ADD VALUE 'thing';--> statement-breakpoint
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
CREATE TABLE "id_checks" (
	"user_id" bigint PRIMARY KEY NOT NULL,
	"phone" varchar(16),
	"kind" varchar(8) NOT NULL,
	"photo_key" varchar(120),
	"status" varchar(8) DEFAULT 'waiting' NOT NULL,
	"note" varchar(300),
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	CONSTRAINT "id_checks_photoKey_unique" UNIQUE("photo_key"),
	CONSTRAINT "id_checks_kind" CHECK ("id_checks"."kind" in ('kebele', 'fayda', 'passport')),
	CONSTRAINT "id_checks_status" CHECK ("id_checks"."status" in ('waiting', 'approved', 'ask', 'declined'))
);
--> statement-breakpoint
CREATE TABLE "order_problems" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "order_problems_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"shop_id" integer NOT NULL,
	"order_id" integer NOT NULL,
	"buyer_id" bigint NOT NULL,
	"reason" varchar(8) NOT NULL,
	"body" varchar(1000),
	"photos" text[] DEFAULT '{}' NOT NULL,
	"status" varchar(8) DEFAULT 'open' NOT NULL,
	"answer" varchar(8),
	"answer_note" varchar(500),
	"answered_by" bigint,
	"answered_at" timestamp with time zone,
	"team_at" timestamp with time zone,
	"outcome" varchar(500),
	"closed_by" bigint,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_problems_orderId_unique" UNIQUE("order_id"),
	CONSTRAINT "order_problems_reason" CHECK ("order_problems"."reason" in ('wrong', 'broken', 'missing', 'other')),
	CONSTRAINT "order_problems_answer" CHECK ("order_problems"."answer" in ('replace', 'refund', 'explain')),
	CONSTRAINT "order_problems_status" CHECK ("order_problems"."status" in ('open', 'answered', 'team', 'solved', 'closed'))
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
CREATE TABLE "question_messages" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "question_messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"thread_id" integer NOT NULL,
	"side" varchar(6) NOT NULL,
	"author_id" bigint NOT NULL,
	"body" varchar(500) NOT NULL,
	"public_for" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "question_messages_side" CHECK ("question_messages"."side" in ('buyer', 'seller'))
);
--> statement-breakpoint
CREATE TABLE "question_threads" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "question_threads_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" varchar(8) NOT NULL,
	"target_id" integer NOT NULL,
	"buyer_id" bigint NOT NULL,
	"shop_id" integer,
	"seller_id" bigint,
	"waiting" boolean DEFAULT true NOT NULL,
	"new_for_buyer" timestamp with time zone,
	"new_for_seller" timestamp with time zone,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stopped_at" timestamp with time zone,
	"stopped_by" varchar(6),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "question_threads_kind" CHECK ("question_threads"."kind" in ('item', 'thing', 'auction')),
	CONSTRAINT "question_threads_side" CHECK (num_nonnulls("question_threads"."shop_id", "question_threads"."seller_id") = 1)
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
CREATE TABLE "thing_photos" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "thing_photos_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"thing_id" integer NOT NULL,
	"key" varchar(120),
	"sort" smallint DEFAULT 0 NOT NULL,
	"across" bigint,
	"down" bigint,
	CONSTRAINT "thing_photos_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "things" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "things_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"public_id" varchar(6) NOT NULL,
	"seller_id" bigint NOT NULL,
	"phone" varchar(16),
	"name" varchar(80) NOT NULL,
	"description" varchar(1000),
	"price_santim" bigint NOT NULL,
	"talks" boolean DEFAULT false NOT NULL,
	"category" varchar(24) NOT NULL,
	"condition" varchar(8) NOT NULL,
	"area" varchar(40) NOT NULL,
	"show_phone" boolean DEFAULT false NOT NULL,
	"search_text" text DEFAULT '' NOT NULL,
	"status" varchar(8) NOT NULL,
	"note" varchar(300),
	"extra" boolean DEFAULT false NOT NULL,
	"ok" boolean DEFAULT false NOT NULL,
	"ok_price_santim" bigint,
	"opened" integer DEFAULT 0 NOT NULL,
	"compared_at" timestamp with time zone,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"asked_at" timestamp with time zone,
	"client_key" varchar(40),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "things_publicId_unique" UNIQUE("public_id"),
	CONSTRAINT "things_price" CHECK ("things"."price_santim" > 0),
	CONSTRAINT "things_status" CHECK ("things"."status" in ('unpaid', 'waiting', 'live', 'declined', 'ended', 'sold', 'removed')),
	CONSTRAINT "things_condition" CHECK ("things"."condition" in ('new', 'like_new', 'good', 'used', 'parts')),
	CONSTRAINT "things_live_end" CHECK ("things"."status" <> 'live' or "things"."ends_at" is not null)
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
ALTER TABLE "payments" DROP CONSTRAINT "payments_kind_target";--> statement-breakpoint
ALTER TABLE "reports" ALTER COLUMN "shop_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "normal_price_santim" bigint;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "price_kind" varchar(10);--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "deal_item_id" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "source" varchar(8) DEFAULT 'cart' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "thing_id" integer;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "tools" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "thing_id" integer;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "thread_id" integer;--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "photos" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "variant_stock" ADD COLUMN "set_aside" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bans" ADD CONSTRAINT "bans_lifted_by_users_id_fk" FOREIGN KEY ("lifted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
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
ALTER TABLE "id_checks" ADD CONSTRAINT "id_checks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "id_checks" ADD CONSTRAINT "id_checks_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_answered_by_users_id_fk" FOREIGN KEY ("answered_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_order_fk" FOREIGN KEY ("shop_id","order_id") REFERENCES "public"."orders"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_history" ADD CONSTRAINT "price_history_variant_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variants"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_messages" ADD CONSTRAINT "question_messages_thread_id_question_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."question_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_messages" ADD CONSTRAINT "question_messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_threads" ADD CONSTRAINT "question_threads_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_threads" ADD CONSTRAINT "question_threads_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_threads" ADD CONSTRAINT "question_threads_seller_id_users_id_fk" FOREIGN KEY ("seller_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_ban_id_bans_id_fk" FOREIGN KEY ("ban_id") REFERENCES "public"."bans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strikes" ADD CONSTRAINT "strikes_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thing_photos" ADD CONSTRAINT "thing_photos_thing_id_things_id_fk" FOREIGN KEY ("thing_id") REFERENCES "public"."things"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "things" ADD CONSTRAINT "things_seller_id_users_id_fk" FOREIGN KEY ("seller_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "things" ADD CONSTRAINT "things_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale" ADD CONSTRAINT "wholesale_product_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."products"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bans_user_idx" ON "bans" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "bans_phone_idx" ON "bans" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "bans_shop_idx" ON "bans" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "bans_to_apply_idx" ON "bans" USING btree ("id") WHERE "bans"."applied_at" is null;--> statement-breakpoint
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
CREATE INDEX "id_checks_status_idx" ON "id_checks" USING btree ("status","sent_at");--> statement-breakpoint
CREATE INDEX "id_checks_phone_idx" ON "id_checks" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "order_problems_shop_idx" ON "order_problems" USING btree ("shop_id","status","id");--> statement-breakpoint
CREATE INDEX "order_problems_status_idx" ON "order_problems" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "order_problems_buyer_idx" ON "order_problems" USING btree ("buyer_id");--> statement-breakpoint
CREATE INDEX "order_problems_photos_idx" ON "order_problems" USING gin ("photos");--> statement-breakpoint
CREATE INDEX "price_history_variant_idx" ON "price_history" USING btree ("variant_id","at");--> statement-breakpoint
CREATE INDEX "question_messages_thread_idx" ON "question_messages" USING btree ("thread_id","id");--> statement-breakpoint
CREATE INDEX "question_messages_author_idx" ON "question_messages" USING btree ("author_id");--> statement-breakpoint
CREATE INDEX "question_messages_public_idx" ON "question_messages" USING btree ("thread_id") WHERE "question_messages"."public_for" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "question_threads_once" ON "question_threads" USING btree ("kind","target_id","buyer_id");--> statement-breakpoint
CREATE INDEX "question_threads_shop_idx" ON "question_threads" USING btree ("shop_id","last_at");--> statement-breakpoint
CREATE INDEX "question_threads_seller_idx" ON "question_threads" USING btree ("seller_id","last_at");--> statement-breakpoint
CREATE INDEX "question_threads_buyer_idx" ON "question_threads" USING btree ("buyer_id","last_at");--> statement-breakpoint
CREATE UNIQUE INDEX "strikes_once" ON "strikes" USING btree ("user_id","about");--> statement-breakpoint
CREATE INDEX "strikes_phone_idx" ON "strikes" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "strikes_status_idx" ON "strikes" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "strikes_shop_idx" ON "strikes" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "thing_photos_thing_idx" ON "thing_photos" USING btree ("thing_id","sort");--> statement-breakpoint
CREATE UNIQUE INDEX "things_client_key" ON "things" USING btree ("seller_id","client_key");--> statement-breakpoint
CREATE INDEX "things_seller_idx" ON "things" USING btree ("seller_id","id");--> statement-breakpoint
CREATE INDEX "things_phone_idx" ON "things" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "things_status_idx" ON "things" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "things_live_idx" ON "things" USING btree ("ends_at") WHERE "things"."status" = 'live';--> statement-breakpoint
CREATE INDEX "wholesale_shop_idx" ON "wholesale" USING btree ("shop_id");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_thing_id_things_id_fk" FOREIGN KEY ("thing_id") REFERENCES "public"."things"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_thing_id_things_id_fk" FOREIGN KEY ("thing_id") REFERENCES "public"."things"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_thread_id_question_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."question_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_items_deal_idx" ON "order_items" USING btree ("deal_item_id") WHERE "order_items"."deal_item_id" is not null;--> statement-breakpoint
CREATE INDEX "payments_thing_idx" ON "payments" USING btree ("thing_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reports_open_thing" ON "reports" USING btree ("reporter_id","thing_id") WHERE "reports"."status" = 'open' and "reports"."thing_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "reports_open_thread" ON "reports" USING btree ("reporter_id","thread_id") WHERE "reports"."status" = 'open' and "reports"."thread_id" is not null;--> statement-breakpoint
CREATE INDEX "reviews_photos_idx" ON "reviews" USING gin ("photos");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_kind_target" CHECK (("payments"."kind" = 'opening' and "payments"."application_id" is not null) or ("payments"."kind" = 'plan' and "payments"."shop_id" is not null and "payments"."plan_id" is not null and "payments"."months" > 0) or ("payments"."kind"::text = 'ad' and "payments"."shop_id" is not null and "payments"."ad_id" is not null) or ("payments"."kind"::text = 'thing' and "payments"."thing_id" is not null));--> statement-breakpoint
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
