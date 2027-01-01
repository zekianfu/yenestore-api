CREATE TABLE "computer_logins" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "computer_logins_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"code_hash" varchar(64) NOT NULL,
	"secret_hash" varchar(64) NOT NULL,
	"number" smallint NOT NULL,
	"device" varchar(60) NOT NULL,
	"user_id" bigint,
	"approved_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "computer_logins_codeHash_unique" UNIQUE("code_hash"),
	CONSTRAINT "computer_logins_secretHash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
ALTER TABLE "computer_logins" ADD CONSTRAINT "computer_logins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "computer_logins_user_idx" ON "computer_logins" USING btree ("user_id","approved_at");