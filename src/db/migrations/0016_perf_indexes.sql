SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_order_shop_fk" FOREIGN KEY ("shop_id","order_id") REFERENCES "public"."orders"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "products_search_trgm_gist" ON "products" USING gist ("search_text" gist_trgm_ops);