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
