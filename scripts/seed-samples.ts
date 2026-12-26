/**
 * Sample shops for the kinds that had none on a local machine (cars for sale, car rental, houses),
 * and more items for the clothes and general shops. Products and prices are samples.
 * Local dev database only. Safe to run twice: a shop or item that exists is left alone.
 * The new shops get the same owners as "bole-mobile", so its owner sees their requests.
 *
 *   npx tsx scripts/seed-samples.ts
 */
import "../src/config/load-dotenv";
import { and, eq } from "drizzle-orm";
import { db, sql } from "../src/db";
import {
  branches,
  categories,
  products,
  shopCodes,
  shopMembers,
  shops,
  variantStock,
  variants,
} from "../src/db/schema";
import { newProductPublicId } from "../src/lib/ids";
import { productSearchText } from "../src/services/catalogue";

const url = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^@/?#]*@(127\.0\.0\.1|localhost)(:\d+)?\/yenestore(\?|$)/.test(url)) {
  throw new Error("refusing: only the local yenestore database");
}

const etb = (n: number) => n * 100;
type Unit = "item" | "day" | "month";
interface Item {
  category: string;
  name: string;
  facts: Record<string, string>;
  description?: string;
  unit?: Unit;
  optionNames?: string[];
  variants: Array<{ options?: string[]; price: number; stock: number }>;
}
interface NewShop {
  code: string;
  name: string;
  type: string;
  colour: string;
  welcome: string;
  area: string;
  address: string;
  hours: string;
  items: Item[];
}

const one = (price: number): Item["variants"] => [{ price, stock: 1 }];

const NEW_SHOPS: NewShop[] = [
  {
    code: "addis-cars",
    name: "Addis Cars",
    type: "cars",
    colour: "#1C3D5A",
    welcome: "Checked used cars with papers ready. Visit us or ask about any car.",
    area: "CMC",
    address: "CMC Road, near Michael church",
    hours: "Mon–Sat 8:30–18:00",
    items: [
      {
        category: "Small cars",
        name: "Toyota Vitz 2014",
        description: "One owner, full service record. New tyres.",
        facts: {
          make: "Toyota",
          model: "Vitz",
          year: "2014",
          km: "86,000",
          gearbox: "Automatic",
          fuel: "Petrol",
          condition: "Used",
          plate: "Code 2",
        },
        variants: one(1_250_000),
      },
      {
        category: "Small cars",
        name: "Suzuki Dzire 2021",
        facts: {
          make: "Suzuki",
          model: "Dzire",
          year: "2021",
          km: "31,000",
          gearbox: "Manual",
          fuel: "Petrol",
          condition: "Used",
        },
        variants: one(1_890_000),
      },
      {
        category: "SUVs",
        name: "Hyundai Tucson 2019",
        description: "Diesel, panoramic roof, reverse camera.",
        facts: {
          make: "Hyundai",
          model: "Tucson",
          year: "2019",
          km: "42,000",
          gearbox: "Automatic",
          fuel: "Diesel",
          condition: "Used",
        },
        variants: one(3_400_000),
      },
      {
        category: "SUVs",
        name: "Toyota Land Cruiser Prado 2016",
        facts: {
          make: "Toyota",
          model: "Land Cruiser Prado",
          year: "2016",
          km: "118,000",
          gearbox: "Automatic",
          fuel: "Diesel",
          condition: "Used",
        },
        variants: one(7_900_000),
      },
      {
        category: "Electric",
        name: "BYD Atto 3 2024",
        description: "Electric, about 420 km a charge. Home charger included.",
        facts: {
          make: "BYD",
          model: "Atto 3",
          year: "2024",
          km: "3,500",
          gearbox: "Automatic",
          fuel: "Electric",
          condition: "Used, like new",
        },
        variants: one(4_600_000),
      },
    ],
  },
  {
    code: "selam-rent",
    name: "Selam Car Rental",
    type: "car_rental",
    colour: "#0A7E5C",
    welcome: "Cars by the day, with or without a driver. Airport pick-up on request.",
    area: "Bole",
    address: "Bole Atlas, behind Getfam Hotel",
    hours: "Every day 7:00–21:00",
    items: [
      {
        category: "Cars",
        name: "Toyota Corolla",
        facts: {
          make: "Toyota",
          model: "Corolla",
          year: "2018",
          gearbox: "Automatic",
          seats: "5",
          driver: "With or without driver",
        },
        unit: "day",
        variants: one(4_500),
      },
      {
        category: "Cars",
        name: "Toyota Yaris",
        facts: {
          make: "Toyota",
          model: "Yaris",
          year: "2017",
          gearbox: "Automatic",
          seats: "5",
          driver: "Without driver",
        },
        unit: "day",
        variants: one(3_200),
      },
      {
        category: "Vans and 4x4",
        name: "Toyota Hiace (12 seats)",
        description: "For groups and trips out of Addis. Comes with a driver.",
        facts: {
          make: "Toyota",
          model: "Hiace",
          year: "2019",
          gearbox: "Manual",
          seats: "12",
          driver: "With driver",
        },
        unit: "day",
        variants: one(9_000),
      },
      {
        category: "Vans and 4x4",
        name: "Toyota Land Cruiser V8",
        facts: {
          make: "Toyota",
          model: "Land Cruiser V8",
          year: "2015",
          gearbox: "Automatic",
          seats: "7",
          driver: "With driver",
        },
        unit: "day",
        variants: one(14_000),
      },
    ],
  },
  {
    code: "bole-homes",
    name: "Bole Homes",
    type: "houses",
    colour: "#8A5A2B",
    welcome: "Flats and houses to rent or buy in Bole, CMC and Ayat. Book a visit.",
    area: "Bole",
    address: "Bole Medhanialem, Shola building, 3rd floor",
    hours: "Mon–Sat 9:00–18:00",
    items: [
      {
        category: "For rent",
        name: "2-bedroom flat, Bole",
        description: "Near Edna Mall. Water tank and backup power.",
        facts: {
          for: "Rent",
          bedrooms: "2",
          bathrooms: "1",
          area: "90",
          furnished: "Yes",
          place: "Bole, near Edna Mall",
        },
        unit: "month",
        variants: one(35_000),
      },
      {
        category: "For rent",
        name: "Studio, Kazanchis",
        facts: {
          for: "Rent",
          bedrooms: "1",
          bathrooms: "1",
          area: "45",
          furnished: "No",
          place: "Kazanchis",
        },
        unit: "month",
        variants: one(18_000),
      },
      {
        category: "For sale",
        name: "3-bedroom apartment, CMC",
        description: "Title deed ready. Parking for one car.",
        facts: {
          for: "Sale",
          bedrooms: "3",
          bathrooms: "2",
          area: "140",
          furnished: "No",
          place: "CMC, Sunshine area",
        },
        variants: one(9_800_000),
      },
      {
        category: "For sale",
        name: "G+1 house, Ayat",
        facts: {
          for: "Sale",
          bedrooms: "5",
          bathrooms: "3",
          area: "250",
          furnished: "No",
          place: "Ayat, zone 4",
        },
        variants: one(24_000_000),
      },
    ],
  },
];

/** More for the clothes and general shops that already exist. */
const MORE: Record<string, Item[]> = {
  "kidus-fashion": [
    {
      category: "Habesha",
      name: "Habesha kemis",
      description: "Hand-woven cotton with tilet border.",
      facts: { material: "Cotton", for: "Women", fit: "Regular", care: "Hand wash cold" },
      optionNames: ["Size"],
      variants: [
        { options: ["S"], price: 4_500, stock: 3 },
        { options: ["M"], price: 4_500, stock: 5 },
        { options: ["L"], price: 4_800, stock: 2 },
      ],
    },
    {
      category: "Habesha",
      name: "Netela scarf",
      facts: { material: "Cotton", for: "Unisex" },
      variants: [{ price: 1_200, stock: 10 }],
    },
    {
      category: "Everyday",
      name: "Denim jacket",
      facts: { brand: "Levi's", material: "Denim", for: "Unisex", fit: "Regular" },
      optionNames: ["Size"],
      variants: [
        { options: ["M"], price: 3_900, stock: 4 },
        { options: ["L"], price: 3_900, stock: 3 },
        { options: ["XL"], price: 3_900, stock: 1 },
      ],
    },
    {
      category: "Everyday",
      name: "Linen shirt",
      facts: { material: "Linen", for: "Men", fit: "Slim" },
      optionNames: ["Size", "Colour"],
      variants: [
        { options: ["M", "White"], price: 2_200, stock: 4 },
        { options: ["L", "White"], price: 2_200, stock: 2 },
        { options: ["M", "Sky blue"], price: 2_200, stock: 3 },
      ],
    },
    {
      category: "Shoes",
      name: "Leather sandals",
      facts: { material: "Leather", for: "Women" },
      optionNames: ["Size"],
      variants: [
        { options: ["38"], price: 1_800, stock: 2 },
        { options: ["39"], price: 1_800, stock: 3 },
        { options: ["40"], price: 1_800, stock: 2 },
      ],
    },
  ],
  selam: [
    {
      category: "Kitchen",
      name: "Jebena (clay coffee pot)",
      facts: { brand: "Handmade" },
      variants: [{ price: 650, stock: 12 }],
    },
    {
      category: "Kitchen",
      name: "Mitad (electric injera stove)",
      description: "60 cm, 1,800 W. One year warranty.",
      facts: { brand: "Selam" },
      variants: [{ price: 7_800, stock: 4 }],
    },
    {
      category: "Kitchen",
      name: "Coffee cups, set of 6",
      facts: {},
      optionNames: ["Colour"],
      variants: [
        { options: ["White"], price: 480, stock: 8 },
        { options: ["Green"], price: 480, stock: 5 },
      ],
    },
    {
      category: "Home",
      name: "Rechargeable lamp",
      facts: { brand: "Philips" },
      variants: [{ price: 1_350, stock: 9 }],
    },
    {
      category: "Home",
      name: "Woven floor mat",
      facts: {},
      optionNames: ["Size"],
      variants: [
        { options: ["120 × 180 cm"], price: 2_100, stock: 3 },
        { options: ["160 × 230 cm"], price: 3_400, stock: 2 },
      ],
    },
  ],
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function addItems(tx: Tx, shopId: number, branchId: number, items: Item[]) {
  let added = 0;
  const cats = new Map(
    (
      await tx
        .select({ id: categories.id, name: categories.name })
        .from(categories)
        .where(eq(categories.shopId, shopId))
    ).map((c) => [c.name, c.id]),
  );
  for (const [i, p] of items.entries()) {
    const [have] = await tx
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.shopId, shopId), eq(products.name, p.name)));
    if (have) continue;
    let catId = cats.get(p.category);
    if (!catId) {
      const [cat] = await tx
        .insert(categories)
        .values({ shopId, name: p.category, sort: cats.size })
        .returning();
      catId = cat!.id;
      cats.set(p.category, catId);
    }
    const [row] = await tx
      .insert(products)
      .values({
        shopId,
        publicId: newProductPublicId(),
        categoryId: catId,
        name: p.name,
        searchText: productSearchText(p.name, p.facts),
        description: p.description ?? null,
        facts: p.facts,
        priceUnit: p.unit ?? "item",
        optionNames: p.optionNames ?? [],
        status: "active",
        publishedAt: new Date(),
        sort: 100 + i,
      })
      .returning();
    for (const [j, v] of p.variants.entries()) {
      const [variant] = await tx
        .insert(variants)
        .values({ shopId, productId: row!.id, options: v.options ?? [], priceSantim: etb(v.price), sort: j })
        .returning();
      await tx.insert(variantStock).values({ shopId, variantId: variant!.id, branchId, onHand: v.stock });
    }
    added++;
  }
  return added;
}

async function main() {
  const [bole] = await db.select({ id: shops.id }).from(shops).where(eq(shops.code, "bole-mobile"));
  const owners = bole
    ? await db
        .select({ userId: shopMembers.userId })
        .from(shopMembers)
        .where(and(eq(shopMembers.shopId, bole.id), eq(shopMembers.role, "owner")))
    : [];

  for (const s of NEW_SHOPS) {
    const [existing] = await db.select({ id: shops.id }).from(shops).where(eq(shops.code, s.code));
    if (existing) {
      console.log(`• ${s.code} already exists, left as it is`);
      continue;
    }
    const n = await db.transaction(async (tx) => {
      const [shop] = await tx
        .insert(shops)
        .values({
          code: s.code,
          name: s.name,
          type: s.type,
          status: "open",
          openedAt: new Date(),
          accentColor: s.colour,
          welcomeText: s.welcome,
          languages: ["am", "en"],
          city: "Addis Ababa",
          area: s.area,
          deliveryEnabled: false,
          pickupEnabled: true,
          pickupAddress: s.address,
          pickupHours: s.hours,
        })
        .returning();
      const id = shop!.id;
      await tx.insert(shopCodes).values({ code: s.code, shopId: id });
      const [branch] = await tx
        .insert(branches)
        .values({ shopId: id, name: s.area, address: s.address, isDefault: true })
        .returning();
      for (const o of owners) {
        await tx
          .insert(shopMembers)
          .values({ shopId: id, userId: o.userId, role: "owner" })
          .onConflictDoNothing();
      }
      return addItems(tx, id, branch!.id, s.items);
    });
    console.log(`✓ created ${s.code} with ${n} items`);
  }

  for (const [code, items] of Object.entries(MORE)) {
    const [shop] = await db.select({ id: shops.id }).from(shops).where(eq(shops.code, code));
    if (!shop) {
      console.log(`• ${code} not found, skipped`);
      continue;
    }
    const [branch] = await db
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.shopId, shop.id), eq(branches.isDefault, true)));
    if (!branch) {
      console.log(`• ${code} has no main branch, skipped`);
      continue;
    }
    const n = await db.transaction((tx) => addItems(tx, shop.id, branch.id, items));
    console.log(`✓ ${code}: ${n} items added`);
  }
  console.log(`owners copied from bole-mobile: ${owners.length}`);
}

main()
  .then(() => sql.end())
  .catch(async (err) => {
    console.error("✗ samples failed", err);
    await sql.end();
    process.exit(1);
  });
