CREATE TYPE "public"."payment_kind" AS ENUM('opening', 'plan');--> statement-breakpoint
CREATE TYPE "public"."payment_method" AS ENUM('telebirr', 'bank');--> statement-breakpoint
CREATE TYPE "public"."payment_status" AS ENUM('waiting', 'confirmed', 'rejected', 'to_refund', 'refunded');--> statement-breakpoint
CREATE TABLE "payments" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "payments_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" "payment_kind" NOT NULL,
	"shop_id" integer,
	"application_id" integer,
	"plan_id" integer,
	"months" smallint,
	"amount_santim" bigint NOT NULL,
	"method" "payment_method" NOT NULL,
	"reference" varchar(40) NOT NULL,
	"receipt_key" varchar(120),
	"status" "payment_status" DEFAULT 'waiting' NOT NULL,
	"submitted_by" bigint NOT NULL,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	"note" varchar(300),
	"covered_from" timestamp with time zone,
	"covered_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_kind_target" CHECK (("payments"."kind" = 'opening' and "payments"."application_id" is not null) or ("payments"."kind" = 'plan' and "payments"."shop_id" is not null and "payments"."plan_id" is not null and "payments"."months" > 0))
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "plans_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" varchar(40) NOT NULL,
	"monthly_santim" bigint DEFAULT 0 NOT NULL,
	"yearly_santim" bigint DEFAULT 0 NOT NULL,
	"max_products" integer,
	"max_team" smallint,
	"hide_other_shops" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"sort" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shops" DROP CONSTRAINT "shops_status_by";--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "fee_method" "payment_method";--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "fee_reference" varchar(40);--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "fee_receipt_key" varchar(120);--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "fee_santim" bigint;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "plan_id" integer;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "paid_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "free_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shops" ADD COLUMN "free_forever" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payments_reference_key" ON "payments" USING btree ("method","reference") WHERE "payments"."status" <> 'rejected';--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "payments" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "payments_shop_idx" ON "payments" USING btree ("shop_id","id");--> statement-breakpoint
CREATE INDEX "payments_application_idx" ON "payments" USING btree ("application_id");--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shops" ADD CONSTRAINT "shops_status_by" CHECK ("shops"."status_by" is null or "shops"."status_by" in ('owner', 'platform', 'billing'));--> statement-breakpoint
-- Three plans to start with, without prices or limits: the super admin sets them.
INSERT INTO "plans" ("name", "sort") VALUES ('Basic', 1), ('Pro', 2), ('Business', 3);
