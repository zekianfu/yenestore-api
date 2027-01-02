/**
 * The search with 100,000 practice items (search round): fills its own local database, then times
 * the searches, filters and suggestions people use. Every name and number in it is made up.
 *
 *   createdb yenestore_find_perf; DATABASE_URL=… npx tsx scripts/migrate.ts
 *   DATABASE_URL=…/yenestore_find_perf npx tsx scripts/perf/find-speed.mts [fill] [time] [sweep]
 */
if (
  !/^postgres(ql)?:\/\/[^@/?#]*@(127\.0\.0\.1|localhost)(:\d+)?\/yenestore_find_perf$/.test(
    process.env.DATABASE_URL ?? "",
  )
)
  throw new Error("refusing: yenestore_find_perf on this machine only");
const { db } = await import("../../src/db");
const { sql } = await import("drizzle-orm");
const { find, findFilters, readAddress } = await import("../../src/services/find");
const { suggest, homeExtras, searchStart } = await import("../../src/services/find-suggest");
const { findSweep } = await import("../../src/services/find-index");
const { shopWords } = await import("../../src/services/find-lexicon");

const ITEMS = 100_000;
const SHOPS = 1_000;
// The same numbers every time.
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648);
const one = <T,>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]!;

const COLOURS = [
  "Black",
  "White",
  "Red",
  "Blue",
  "Green",
  "Brown",
  "Pink",
  "Grey",
  "Gold",
  "ጥቁር",
  "ነጭ",
  "ቀይ",
];
const AREAS = ["Bole", "Piassa", "Megenagna", "Merkato", "Kazanchis", "CMC", "Sarbet", "Gerji"];
type Make = () => {
  name: string;
  price: number;
  options: string[];
  versions: string[][];
  facts: Record<string, string>;
};
const shoe = (): string[][] => {
  const c = one(COLOURS);
  return [38, 40, 42, 44].map((s) => [String(s), c]);
};
const wear = (): string[][] => {
  const c = one(COLOURS);
  return ["S", "M", "L", "XL"].map((s) => [s, c]);
};
const phone = (): string[][] => ["128GB", "256GB"].map((s) => [s, one(COLOURS)]);
const KINDS: { kind: string; makes: Make[] }[] = [
  {
    kind: "clothes",
    makes: [
      () => ({
        name: `${one(["Nike", "Adidas", "Puma", "Skechers", "Leather", "Running", "Canvas", "School", "የቆዳ"])} ${one(["shoes", "sneakers", "boots", "sandals", "ጫማ"])} ${one(["Air", "Classic", "Pro", "Max", "Lite", "Street"])} ${Math.floor(rnd() * 900)}`,
        price: 1200 + rnd() * 9000,
        options: ["Size", "Colour"],
        versions: shoe(),
        facts: { for: one(["Women", "Men", "Kids"]) },
      }),
      () => ({
        name: `${one(["Habesha", "Evening", "Summer", "Cotton", "Silk", "የሐበሻ", "Long", "Office"])} ${one(["dress", "kemis", "shirt", "jacket", "trousers", "ቀሚስ", "suit", "t-shirt", "hoodie"])} ${one(["Selam", "Abeba", "Lily", "Classic", "Gold", "New"])} ${Math.floor(rnd() * 900)}`,
        price: 600 + rnd() * 9000,
        options: ["Size", "Colour"],
        versions: wear(),
        facts: { for: one(["Women", "Men", "Kids"]) },
      }),
      () => ({
        name: `${one(["Leather", "School", "Travel", "Laptop", "Ladies", "የቆዳ", "Canvas"])} ${one(["bag", "handbag", "backpack", "tote", "ቦርሳ", "wallet", "suitcase"])} ${Math.floor(rnd() * 900)}`,
        price: 700 + rnd() * 6000,
        options: ["Colour"],
        versions: [[one(COLOURS)], [one(COLOURS)]].filter((v, i, a) => i === 0 || v[0] !== a[0]![0]),
        facts: { material: "Leather" },
      }),
    ],
  },
  {
    kind: "phones",
    makes: [
      () => ({
        name: `${one(["iPhone", "iPhone", "Samsung Galaxy", "Tecno Spark", "Redmi Note", "Infinix Hot", "Google Pixel"])} ${10 + Math.floor(rnd() * 15)} ${one(["", "Pro", "Pro Max", "Plus", "Ultra"])}`.trim(),
        price: 9000 + rnd() * 140000,
        options: ["Storage", "Colour"],
        versions: phone(),
        facts: { condition: one(["New", "Used", "Like new"]) },
      }),
      () => ({
        name: `${one(["Phone", "iPhone 13", "Samsung", "Fast", "Wireless"])} ${one(["case", "charger", "screen protector", "earphones", "power bank", "cable", "ቻርጀር"])} ${Math.floor(rnd() * 900)}`,
        price: 200 + rnd() * 3000,
        options: [],
        versions: [[]],
        facts: {},
      }),
    ],
  },
  {
    kind: "general",
    makes: [
      () => ({
        name: `${one(["Electric", "Steel", "Wooden", "Modern", "Large", "Small"])} ${one(["kettle", "blender", "air fryer", "sofa", "coffee table", "chair", "bed", "mirror", "carpet", "ምጣድ", "lamp"])} ${Math.floor(rnd() * 900)}`,
        price: 500 + rnd() * 40000,
        options: [],
        versions: [[]],
        facts: {},
      }),
      () => ({
        name: `${one(["Perfume", "Face cream", "Hair oil", "Lipstick", "ሽቶ", "Shampoo", "ማር", "Coffee", "በርበሬ"])} ${one(["Rose", "Gold", "Natural", "Classic", "Habesha"])} ${Math.floor(rnd() * 900)}`,
        price: 150 + rnd() * 5000,
        options: [],
        versions: [[]],
        facts: {},
      }),
    ],
  },
  {
    kind: "houses",
    makes: [
      () => ({
        name: `${1 + Math.floor(rnd() * 5)}-bedroom ${one(["apartment", "house", "condominium", "villa"])} ${one(AREAS)} ${Math.floor(rnd() * 900)}`,
        price: 15000 + rnd() * 900000,
        options: [],
        versions: [[]],
        facts: { for: one(["Rent", "Sale"]), place: one(AREAS), bedrooms: String(1 + Math.floor(rnd() * 5)) },
      }),
    ],
  },
  {
    kind: "cars",
    makes: [
      () => ({
        name: `${one(["Toyota Corolla", "Toyota Vitz", "Suzuki Dzire", "Hyundai Tucson", "BYD Song", "Toyota Hilux"])} ${2005 + Math.floor(rnd() * 21)} ${Math.floor(rnd() * 900)}`,
        price: 700000 + rnd() * 5000000,
        options: [],
        versions: [[]],
        facts: { gearbox: one(["Automatic", "Manual"]), fuel: one(["Petrol", "Diesel", "Electric"]) },
      }),
    ],
  },
];

async function fill() {
  const [{ n }] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from shops`)) as unknown as [
    { n: number },
  ];
  if (n) throw new Error("refusing: this database already has shops");
  const t = performance.now();
  await db.execute(sql`insert into users (id, first_name, language) values (20000001, 'Owner', 'en')`);
  const shops = Array.from({ length: SHOPS }, (_, i) => ({
    code: `perf-${i}`,
    name: `${one(["Selam", "Abebe", "Bole", "Hana", "Kidus", "Addis"])} ${one(["Store", "Fashion", "Mobile", "Trading", "House"])} ${i}`,
    kind: KINDS[i % KINDS.length]!.kind,
    area: one(AREAS),
  }));
  await db.execute(sql`
    insert into shops (code, name, type, status, city, area, pickup_enabled, pickup_address, opened_at, free_forever, rating_count, rating_total)
    select x.code, x.name, x.kind, 'open', 'Addis Ababa', x.area, true, x.area, now(), true, 10, 30 + (random() * 20)::int
    from jsonb_to_recordset(${JSON.stringify(shops)}::jsonb) as x(code text, name text, kind text, area text)`);
  await db.execute(sql`insert into shop_codes (code, shop_id) select code, id from shops`);
  await db.execute(sql`insert into branches (shop_id, name, is_default) select id, 'Main', true from shops`);
  const STEP = 2_000;
  for (let at = 0; at < ITEMS; at += STEP) {
    const rows = Array.from({ length: STEP }, (_, i) => {
      const shop = (at + i) % SHOPS;
      const m = one(KINDS[shop % KINDS.length]!.makes)();
      return {
        code: `perf-${shop}`,
        pid: (at + i).toString(36).padStart(6, "0"),
        name: m.name,
        price: Math.round(m.price),
        options: m.options,
        versions: m.versions,
        facts: m.facts,
        sale: rnd() < 0.1,
      };
    });
    await db.execute(sql`
      with x as (select * from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          as r(code text, pid text, name text, price int, options jsonb, versions jsonb, facts jsonb, sale boolean)),
      p as (insert into products (shop_id, public_id, name, search_text, description, facts, option_names, status, published_at)
        select s.id, x.pid, x.name, lower(x.name), 'Good quality. We deliver in Addis Ababa, pay when it arrives.', x.facts, x.options, 'active',
          now() - random() * interval '120 days' from x join shops s on s.code = x.code returning id, shop_id, public_id),
      v as (insert into variants (shop_id, product_id, options, price_santim, was_price_santim, discount_since, sort)
        select p.shop_id, p.id, o.value, x.price * 100, case when x.sale then x.price * 120 end, case when x.sale then now() end, o.ordinality
        from p join x on x.pid = p.public_id cross join lateral jsonb_array_elements(x.versions) with ordinality as o returning id, shop_id)
      insert into variant_stock (shop_id, variant_id, branch_id, on_hand)
        select v.shop_id, v.id, b.id, case when random() < 0.08 then 0 else 10 end from v join branches b on b.shop_id = v.shop_id`);
  }
  await db.execute(sql`analyze`);
  console.log(`filled in ${((performance.now() - t) / 1000).toFixed(0)} s`);
  const s = performance.now();
  const read = await findSweep();
  console.log(`first index: ${read} items in ${((performance.now() - s) / 1000).toFixed(0)} s`);
  await db.execute(sql`analyze product_search`);
}

const at = (values: number[], share: number) =>
  values[Math.min(values.length - 1, Math.floor(values.length * share))]!;
const show = (label: string, ms: number[], more = "") => {
  ms.sort((a, b) => a - b);
  console.log(
    `${label.padEnd(38)} usual ${at(ms, 0.5).toFixed(0).padStart(4)} ms   slow (95%) ${at(ms, 0.95).toFixed(0).padStart(4)} ms   slowest ${ms.at(-1)!.toFixed(0).padStart(4)} ms ${more}`,
  );
};
async function timed(label: string, runs: (() => Promise<unknown>)[], rounds = 5) {
  const ms: number[] = [];
  for (let r = 0; r < rounds; r++)
    for (const run of runs) {
      const t = performance.now();
      await run();
      ms.push(performance.now() - t);
    }
  show(label, ms, `(${ms.length} runs)`);
}
const ask = (address: string) => readAddress((k) => new URLSearchParams(address).get(k) ?? undefined);
const search = (address: string) => () => find({ ...ask(address), count: false });

const WORDS = [
  "shoes",
  "white shoes under 5000",
  "iphone 13 pro",
  "ቦርሳ",
  "leather bag",
  "habesha kemis",
  "samsung",
  "air fryer",
  "2-bedroom in bole",
  "toyota corolla automatic",
  "chama",
  "sneekers size 42",
  "iphnoe 13 por",
  "perfume",
  "black dress size m",
  "charger",
  "sofa",
  "used iphone",
];
async function time() {
  const s = performance.now();
  await shopWords();
  console.log(
    `words into memory: ${(performance.now() - s).toFixed(0)} ms, memory ${Math.round(process.memoryUsage().rss / 1e6)} MB`,
  );
  for (const w of WORDS) {
    const t = performance.now();
    const r = await find({ q: w, count: false });
    console.log(
      `  ${w.padEnd(30)} ${String(r.total).padStart(6)} items  ${(performance.now() - t).toFixed(0)} ms${r.fixed ? `  (read as "${r.fixed.to}")` : ""}`,
    );
  }
  await timed(
    "searches, first page",
    WORDS.map((w) => search(`q=${encodeURIComponent(w)}`)),
  );
  await timed(
    "found nothing: closest items",
    ["piano", "purple shoes size 49", "iphone 13 under 100"].map((w) => search(`q=${encodeURIComponent(w)}`)),
  );
  await timed(
    "page 5",
    ["shoes", "iphone", "bag"].map((w) => search(`q=${w}&page=5`)),
  );
  await timed(
    "lowest price first",
    ["shoes", "iphone", "dress"].map((w) => search(`q=${w}&sort=up`)),
  );
  await timed(
    "with filters chosen",
    ["q=shoes&f=colour:white,size:42", "f=cat:phones,brand:apple&max=50000", "q=dress&sale=1&stock=1"].map(
      search,
    ),
  );
  await timed("everything, newest first", [search("sort=new")]);
  const filters = (a: string) => () => findFilters(ask(a));
  await timed("the Filters page", ["q=shoes", "q=iphone", "q=bag", "f=cat:houses"].map(filters));
  await timed("filters of everything", [filters("sort=new")]);
  const TYPED = [
    "s",
    "sh",
    "sho",
    "shoe",
    "ip",
    "iph",
    "iphone 1",
    "ቦ",
    "ቦር",
    "le",
    "leather b",
    "hab",
    "bl",
    "black d",
    "to",
    "samsu",
  ];
  await timed(
    "suggestions while typing",
    TYPED.map((q) => () => suggest({ q })),
  );
  await timed("before typing, and Home", [() => searchStart(null, "en"), () => homeExtras()]);

  // Many people at once: each worker asks its next question as soon as it has its answer.
  for (const people of [5, 20, 50]) {
    const ms: number[] = [];
    const searches: number[] = [];
    const until = performance.now() + 15_000;
    const from = performance.now();
    await Promise.all(
      Array.from({ length: people }, async (_, n) => {
        for (let i = n; performance.now() < until; i++) {
          const t = performance.now();
          const search = i % 3 === 0;
          if (search) await find({ q: WORDS[i % WORDS.length]!, count: false });
          else await suggest({ q: TYPED[i % TYPED.length]! });
          ms.push(performance.now() - t);
          if (search) searches.push(performance.now() - t);
        }
      }),
    );
    show(
      `${people} at once`,
      ms,
      `(${Math.round(ms.length / ((performance.now() - from) / 1000))} answers a second)`,
    );
    show(`  of these, searches`, searches);
  }
}

/** What the regular sweep costs. Run it a few minutes after the fill, as it looks back 90 seconds. */
async function sweep() {
  const [p] = (await db.execute<{ id: number }>(
    sql`select id from products limit 1 offset 500`,
  )) as unknown as [{ id: number }];
  await db.execute(sql`update products set updated_at = now() where id = ${p.id}`);
  await db.execute(sql`update platform_settings set value = value - 'at' where key = 'find.sweep'`);
  const t = performance.now();
  await findSweep();
  console.log(`sweep with one change: ${(performance.now() - t).toFixed(0)} ms`);
}

if (process.argv.includes("fill")) await fill();
if (process.argv.includes("time")) await time();
if (process.argv.includes("sweep")) await sweep();
process.exit(0);
