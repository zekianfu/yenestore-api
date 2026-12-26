-- Load-test data for the SEPARATE local database yenestore_perf only (R4).
-- 300 open shops, 12,000 products, 24,000 variants, 60,000 buyers, 200,000 orders over 120 days,
-- reviews on part of the delivered orders. Every name and number here is made up.
\set ON_ERROR_STOP on
do $$ begin
  if current_database() <> 'yenestore_perf' then
    raise exception 'refusing: this file only runs on yenestore_perf, not %', current_database();
  end if;
  if exists (select 1 from shops) then
    raise exception 'refusing: yenestore_perf already has shops (drop and recreate it first)';
  end if;
end $$;

begin;
select setseed(0.42);

-- Buyers 10,000,001..10,060,000 with checked phones; owners 20,000,001..20,000,300; staff 30,000,001.
insert into users (id, first_name, last_name, language, phone, phone_verified_at, can_message, created_at)
select 10000000 + g, 'Buyer' || g, 'P', 'en', '+2519' || lpad((10000000 + g)::text, 8, '0'), now(), true,
       now() - (random() * interval '200 days')
from generate_series(1, 60000) g;
insert into users (id, first_name, language, phone, phone_verified_at, can_message)
select 20000000 + g, 'Owner' || g, 'en', '+2517' || lpad(g::text, 8, '0'), now(), true from generate_series(1, 300) g;
insert into users (id, first_name, language, can_message) values (30000001, 'PerfAdmin', 'en', true);
insert into platform_staff (user_id, role) values (30000001, 'super_admin');

insert into shops (code, name, type, status, city, area, delivery_enabled, pickup_enabled, pickup_address,
                   phone, opened_at, created_at, free_forever)
select 'perf-shop-' || g, 'Perf Shop ' || g, (array['phones','clothes','general'])[1 + g % 3], 'open',
       'Addis Ababa', (array['Bole','Piassa','Megenagna','Kazanchis'])[1 + g % 4], true, true, 'Main road ' || g,
       '+2517' || lpad(g::text, 8, '0'), now() - interval '150 days', now() - interval '160 days', true
from generate_series(1, 300) g;
insert into shop_codes (code, shop_id) select code, id from shops;
insert into shop_members (shop_id, user_id, role) select id, 20000000 + split_part(code, '-', 3)::int, 'owner' from shops;
insert into branches (shop_id, name, is_default) select id, 'Main', true from shops;
insert into delivery_zones (shop_id, name, fee_santim, active, sort)
select s.id, z.name, z.fee, true, z.sort from shops s
cross join (values ('Bole', 10000, 1), ('Piassa', 15000, 2)) as z(name, fee, sort);
insert into order_counters (shop_id, next) select id, 1 from shops;

insert into products (shop_id, public_id, name, search_text, status, sort, created_at)
select s.id, lpad(to_hex(s.id * 64 + g), 6, '0'),
       (array['iPhone','Galaxy','Redmi','Shirt','Dress','Kettle','Shoes','Tecno'])[1 + (s.id + g) % 8] || ' model ' || g,
       lower((array['iPhone','Galaxy','Redmi','Shirt','Dress','Kettle','Shoes','Tecno'])[1 + (s.id + g) % 8] || ' model ' || g),
       'active', g, now() - (random() * interval '140 days')
from shops s cross join generate_series(1, 40) g;
insert into variants (shop_id, product_id, options, price_santim, active, sort)
select p.shop_id, p.id, jsonb_build_array(v.o), (500 + (random() * 90000)::int) * 100, true, v.s
from products p cross join (values ('64GB', 1), ('128GB', 2)) as v(o, s);
insert into variant_stock (shop_id, variant_id, branch_id, on_hand, held)
select v.shop_id, v.id, b.id, 100000, 0 from variants v join branches b on b.shop_id = v.shop_id;

-- 200,000 past orders: 90% delivered, 7% cancelled, 3% still open.
create temp table o_src as
select g, 1 + floor(random() * 300)::int as shop_id, 10000001 + floor(random() * 60000)::bigint as buyer_id,
       now() - (random() * interval '120 days') as at, random() as r, random() < 0.5 as pickup
from generate_series(1, 200000) g;
create temp table o_num as
select o.*, row_number() over (partition by shop_id order by at) as num from o_src o;

insert into orders (shop_id, number, public_id, buyer_id, branch_id, status, fulfilment, zone_id, zone_name, address,
                    phone, buyer_name, language, subtotal_santim, delivery_fee_santim, total_santim, stock_state,
                    created_at, updated_at, confirmed_at, delivered_at, cancelled_at, cancel_reason)
select o.shop_id, o.num, substr(md5('o' || o.g), 1, 10), o.buyer_id, b.id,
       (case when o.r < 0.90 then 'delivered' when o.r < 0.97 then 'cancelled' else 'new' end)::order_status,
       (case when o.pickup then 'pickup' else 'delivery' end)::fulfilment,
       case when o.pickup then null else z.id end, case when o.pickup then null else z.name end,
       case when o.pickup then null else 'House ' || o.g end,
       '+2519' || lpad(o.buyer_id::text, 8, '0'), 'Buyer ' || o.buyer_id, 'en',
       ((1 + o.g % 50) * 100000)::bigint, case when o.pickup then 0 else 10000 end,
       ((1 + o.g % 50) * 100000)::bigint + case when o.pickup then 0 else 10000 end,
       (case when o.r < 0.90 then 'taken' when o.r < 0.97 then 'released' else 'released' end)::stock_state,
       o.at, o.at,
       case when o.r < 0.90 then o.at + interval '10 minutes' end,
       case when o.r < 0.90 then o.at + interval '3 hours' end,
       case when o.r >= 0.90 and o.r < 0.97 then o.at + interval '1 hour' end,
       case when o.r >= 0.90 and o.r < 0.97 then 'buyer' end
from o_num o
join branches b on b.shop_id = o.shop_id
join delivery_zones z on z.shop_id = o.shop_id and z.sort = 1;
-- Open sample orders hold no stock, so the load test's stock counts start clean.
update orders set status = 'new', stock_state = 'released' where status = 'new';

insert into order_items (shop_id, order_id, variant_id, product_name, options, unit_price_santim, qty, line_total_santim)
select o.shop_id, o.id, v.id, 'Item', '["64GB"]', o.subtotal_santim, 1, o.subtotal_santim
from orders o
join lateral (select id from variants v where v.shop_id = o.shop_id order by v.id offset (o.id % 80) limit 1) v on true;
update order_counters c set next = m.n + 1 from (select shop_id, max(number) n from orders group by 1) m
where m.shop_id = c.shop_id;
insert into order_events (shop_id, order_id, from_status, to_status, actor_kind, created_at)
select shop_id, id, 'new', status, case when status = 'cancelled' then 'buyer' else 'staff' end::actor_kind,
       coalesce(delivered_at, cancelled_at, created_at)
from orders where status <> 'new';
update users u set last_order_at = m.at from (select buyer_id, max(created_at) at from orders group by 1) m
where m.buyer_id = u.id;

-- Reviews on about 15% of delivered orders.
insert into reviews (shop_id, order_id, buyer_id, rating, body, created_at, updated_at)
select shop_id, id, buyer_id, 3 + (id % 3), case when id % 2 = 0 then 'Good shop, fast delivery.' end,
       delivered_at + interval '1 day', delivered_at + interval '1 day'
from orders where status = 'delivered' and random() < 0.15;
update shops s set rating_count = r.c, rating_total = r.t
from (select shop_id, count(*) c, sum(rating) t from reviews group by 1) r where r.shop_id = s.id;

commit;
analyze;
select (select count(*) from shops) shops, (select count(*) from products) products,
       (select count(*) from orders) orders, (select count(*) from reviews) reviews,
       (select count(*) from users) users;
