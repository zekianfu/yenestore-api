/**
 * Step 1's one shop, added by hand (plan section 13): "Bole Mobile", a phone shop in Addis.
 * Products and prices are samples. Safe to run twice: an existing shop is left alone.
 * Local only: it refuses any database that isn't on this computer.
 *
 *   npm run db:seed
 *   SEED_OWNER_TELEGRAM_ID=<id> npm run db:seed   (also makes that Telegram account the owner)
 */
import "../src/config/load-dotenv";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db";
import {
  branches,
  categories,
  deliveryZones,
  products,
  shopCodes,
  shopMembers,
  shops,
  users,
  variantStock,
  variants,
} from "../src/db/schema";
import { newProductPublicId } from "../src/lib/ids";
import { productSearchText } from "../src/services/catalogue";

// Sample shop and products for a developer's own computer: never a hosted database.
const url = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^@/?#]*@(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) {
  throw new Error("refusing: db:seed is for a local database only (127.0.0.1 or localhost)");
}
// A tunnel can make a hosted database look local: the local development database's name is checked too.
const [{ name } = { name: "" }] = await sql<{ name: string }[]>`select current_database() as name`;
if (name !== "yenestore") {
  await sql.end();
  throw new Error(`refusing: db:seed runs only on the local development database "yenestore", not "${name}"`);
}

const etb = (n: number) => n * 100;

const ZONES: Array<[string, number]> = [
  ["Bole", 100],
  ["Kirkos", 150],
  ["Yeka", 150],
  ["Arada", 150],
  ["Lideta", 150],
  ["Addis Ketema", 150],
  ["Gullele", 200],
  ["Kolfe Keranio", 200],
  ["Nifas Silk-Lafto", 200],
  ["Akaky Kaliti", 250],
  ["Lemi Kura", 250],
];

interface SeedProduct {
  category: string;
  name: string;
  facts: Record<string, string>;
  description?: string;
  optionNames: string[];
  variants: Array<{ options: string[]; price: number; stock: number }>;
}

const PRODUCTS: SeedProduct[] = [
  {
    category: "Phones",
    name: "iPhone 13",
    facts: {
      brand: "Apple",
      condition: "New",
      sim: "Dual SIM (nano + eSIM)",
      warranty: "1 year shop warranty",
    },
    description: "Sealed box. Comes with a USB-C to Lightning cable.",
    optionNames: ["Storage", "Colour"],
    variants: [
      { options: ["128 GB", "Midnight"], price: 62_000, stock: 3 },
      { options: ["128 GB", "Blue"], price: 62_000, stock: 2 },
      { options: ["256 GB", "Midnight"], price: 71_500, stock: 1 },
      { options: ["256 GB", "Blue"], price: 71_500, stock: 0 },
    ],
  },
  {
    category: "Phones",
    name: "Samsung Galaxy A15",
    facts: { brand: "Samsung", condition: "New", sim: "Dual SIM", warranty: "1 year shop warranty" },
    optionNames: ["Storage"],
    variants: [
      { options: ["128 GB"], price: 18_500, stock: 8 },
      { options: ["256 GB"], price: 21_900, stock: 4 },
    ],
  },
  {
    category: "Phones",
    name: "Tecno Spark 20",
    facts: { brand: "Tecno", condition: "New", sim: "Dual SIM", warranty: "1 year shop warranty" },
    optionNames: ["Colour"],
    variants: [
      { options: ["Gravity Black"], price: 12_400, stock: 6 },
      { options: ["Cyber White"], price: 12_400, stock: 5 },
    ],
  },
  {
    category: "Phones",
    name: "iPhone 11 (used)",
    facts: {
      brand: "Apple",
      condition: "Used, very good",
      battery: "86%",
      warranty: "3 months shop warranty",
    },
    optionNames: [],
    variants: [{ options: [], price: 29_000, stock: 1 }],
  },
  {
    category: "Accessories",
    name: "20W USB-C charger",
    facts: { brand: "Apple" },
    optionNames: [],
    variants: [{ options: [], price: 2_300, stock: 15 }],
  },
  {
    category: "Accessories",
    name: "Clear phone case",
    facts: {},
    optionNames: ["Fits"],
    variants: [
      { options: ["iPhone 13"], price: 650, stock: 20 },
      { options: ["Galaxy A15"], price: 550, stock: 12 },
    ],
  },
];

async function main() {
  const code = "bole-mobile";
  const [existing] = await db.select({ id: shops.id }).from(shops).where(eq(shops.code, code));
  let shopId = existing?.id;

  if (!shopId) {
    shopId = await db.transaction(async (tx) => {
      const [shop] = await tx
        .insert(shops)
        .values({
          code,
          name: "Bole Mobile",
          type: "phones",
          status: "open",
          openedAt: new Date(),
          accentColor: "#2A78C0",
          welcomeText: "New and used phones with warranty. Delivery across Addis.",
          languages: ["am", "en", "om"],
          city: "Addis Ababa",
          area: "Bole",
          deliveryEnabled: true,
          pickupEnabled: true,
          pickupAddress: "Bole Road, near Edna Mall",
          pickupHours: "Mon–Sat 9:00–19:00",
        })
        .returning();
      const id = shop!.id;
      await tx.insert(shopCodes).values({ code, shopId: id });
      const [branch] = await tx
        .insert(branches)
        .values({ shopId: id, name: "Bole Road", address: "Bole Road, near Edna Mall", isDefault: true })
        .returning();
      await tx
        .insert(deliveryZones)
        .values(ZONES.map(([name, fee], i) => ({ shopId: id, name, feeSantim: etb(fee), sort: i })));

      const catIds = new Map<string, number>();
      for (const [i, name] of ["Phones", "Accessories"].entries()) {
        const [cat] = await tx.insert(categories).values({ shopId: id, name, sort: i }).returning();
        catIds.set(name, cat!.id);
      }
      for (const [i, p] of PRODUCTS.entries()) {
        const [row] = await tx
          .insert(products)
          .values({
            shopId: id,
            publicId: newProductPublicId(),
            categoryId: catIds.get(p.category)!,
            name: p.name,
            searchText: productSearchText(p.name, p.facts),
            description: p.description ?? null,
            facts: p.facts,
            optionNames: p.optionNames,
            status: "active",
            sort: i,
          })
          .returning();
        for (const [j, v] of p.variants.entries()) {
          const [variant] = await tx
            .insert(variants)
            .values({
              shopId: id,
              productId: row!.id,
              options: v.options,
              priceSantim: etb(v.price),
              sort: j,
            })
            .returning();
          await tx
            .insert(variantStock)
            .values({ shopId: id, variantId: variant!.id, branchId: branch!.id, onHand: v.stock });
        }
      }
      return id;
    });
    console.log(`✓ created shop ${code}`);
  } else {
    console.log(`• shop ${code} already exists, left as it is`);
  }

  const ownerId = Number(process.env.SEED_OWNER_TELEGRAM_ID || 0);
  if (ownerId > 0) {
    await db.insert(users).values({ id: ownerId, firstName: "Owner" }).onConflictDoNothing();
    await db.insert(shopMembers).values({ shopId, userId: ownerId, role: "owner" }).onConflictDoNothing();
    console.log("✓ owner set from SEED_OWNER_TELEGRAM_ID");
  }
}

main()
  .then(() => sql.end())
  .catch(async (err) => {
    console.error("✗ seed failed", err);
    await sql.end();
    process.exit(1);
  });
