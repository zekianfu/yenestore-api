ALTER TABLE "requests" ADD COLUMN "buyer_name" varchar(200);--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "phone" varchar(16);--> statement-breakpoint
-- Requests made before this change: their buyer's name and phone as they are now, except for
-- requests made before the buyer deleted their account (those stay empty, as the shop saw them).
UPDATE "requests" r SET
  "buyer_name" = (
    WITH w AS (SELECT regexp_split_to_array(trim(u.first_name || ' ' || coalesce(u.last_name, '')), '\s+') AS a)
    SELECT CASE WHEN coalesce(a[1], '') = '' THEN 'Buyer'
      WHEN a[2] IS NOT NULL AND a[2] <> '' THEN left(a[1], 20) || ' ' || left(a[2], 1) || '.'
      ELSE left(a[1], 20) END FROM w),
  "phone" = u.phone
FROM "users" u
WHERE u.id = r.buyer_user_id AND (u.forgotten_at IS NULL OR r.created_at > u.forgotten_at);
