/**
 * A small marketplace like the real one: a dozen shops of every kind, written the way owners write
 * (English, Amharic, Amharic in Latin letters, misspelled brands). For the search tests.
 */
import { db } from "../db";
import {
  branches,
  categories,
  productPhotos,
  products,
  shopCodes,
  shopMembers,
  shops,
  variantStock,
  variants,
} from "../db/schema";
import { trustedShopId } from "../db/scope";
import { newProductPublicId } from "../lib/ids";
import { productSearchText } from "../services/catalogue";
import type { User } from "../services/users";

export interface MarketItem {
  name: string;
  /** ETB. */
  price: number;
  stock?: number;
  was?: number;
  facts?: Record<string, string>;
  options?: string[];
  /** Each version's choices, and its own price or stock when different. */
  versions?: { o: string[]; price?: number; stock?: number; was?: number }[];
  about?: string;
  /** The shop's own category. */
  cat?: string;
  unit?: "item" | "day" | "month";
  status?: "active" | "draft" | "hidden";
  nameAm?: string;
  photo?: string;
}
export interface MarketShop {
  code: string;
  name: string;
  kind: string;
  area: string;
  city?: string;
  status?: "open" | "paused" | "setup" | "closed";
  rating?: [count: number, total: number];
  verified?: boolean;
  items: MarketItem[];
}

const sizes = (colour: string, ...list: number[]) => list.map((s) => ({ o: [String(s), colour] }));

export const MARKET: MarketShop[] = [
  {
    code: "kidus-fashion",
    name: "Kidus Fashion",
    kind: "clothes",
    area: "Piassa",
    rating: [22, 100],
    verified: true,
    items: [
      { name: "Habesha kemis", price: 3200, cat: "Traditional", about: "Hand woven, with netela." },
      { name: "Habesha kemis long", price: 5200, cat: "Traditional" },
      { name: "Netela", price: 900, cat: "Traditional" },
      { name: "Leather tote", price: 1200, cat: "Accessories", facts: { material: "Leather" } },
      { name: "Leather wallet", price: 800, cat: "Accessories" },
      {
        name: "White sneakers",
        price: 4500,
        cat: "Shoes",
        options: ["Size"],
        versions: [{ o: ["40"] }, { o: ["42"] }],
      },
      { name: "Sunglasses", price: 850, cat: "Accessories" },
      {
        name: "Evening dress",
        price: 6500,
        was: 8000,
        facts: { for: "Women" },
        options: ["Size", "Colour"],
        versions: [{ o: ["M", "Red"] }, { o: ["L", "Red"] }, { o: ["M", "Black"] }],
      },
      { name: "ቀሚስ", price: 2100, facts: { for: "Women" } },
      { name: "Men's suit", price: 9800, facts: { for: "Men" } },
    ],
  },
  {
    code: "selam-shoes",
    name: "Selam Shoes",
    kind: "clothes",
    area: "Merkato",
    rating: [40, 180],
    verified: true,
    items: [
      {
        name: "Nike Air Max 270",
        price: 4200,
        facts: { brand: "Nike", for: "Men" },
        options: ["Size", "Colour"],
        versions: [...sizes("White", 41, 42, 43), ...sizes("Black", 42, 44)],
      },
      {
        name: "Converse All Star",
        price: 2800,
        facts: { brand: "Converse", for: "Unisex" },
        options: ["Size", "Colour"],
        versions: [...sizes("Red", 40, 42, 44), ...sizes("Navy blue", 46)],
      },
      {
        name: "Running shoes",
        price: 3100,
        was: 3600,
        facts: { brand: "Adidas", for: "Women" },
        options: ["Size", "Colour"],
        versions: [...sizes("Pink", 37, 38), ...sizes("White", 38)],
      },
      { name: "Kids school shoes", price: 1400, options: ["Size"], versions: [{ o: ["30"] }, { o: ["32"] }] },
      { name: "Timberland boots", price: 7200, facts: { brand: "Timberland", for: "Men" } },
      { name: "የወንዶች ቆዳ ጫማ", price: 2600, facts: { material: "ቆዳ" } },
      { name: "Shoe polish black", price: 150 },
      { name: "Football socks", price: 200, about: "Thick socks for football shoes." },
    ],
  },
  {
    code: "bole-mobile",
    name: "Bole Mobile",
    kind: "phones",
    area: "Bole",
    rating: [64, 300],
    verified: true,
    items: [
      {
        name: "iPhone 13 Pro",
        price: 88000,
        facts: { brand: "Apple", model: "iPhone 13 Pro", condition: "New, sealed" },
        options: ["Storage", "Colour"],
        versions: [
          { o: ["128 GB", "Blue"] },
          { o: ["256 GB", "Blue"], price: 96000 },
          { o: ["256 GB", "Gold"], price: 96000, stock: 0 },
        ],
      },
      { name: "iPhone 13 Pro Max 256GB", price: 105000, facts: { brand: "Apple", condition: "New, sealed" } },
      { name: "iPhone 12 128GB", price: 42000, facts: { brand: "Apple", condition: "Used, like new" } },
      {
        name: "iPhone 13 Pro silicone case",
        price: 600,
        about: "Soft case for iPhone 13 Pro, many colours.",
      },
      {
        name: "Samsung Galaxy A54",
        price: 38500,
        was: 41000,
        facts: { brand: "Samsung", condition: "New, sealed" },
      },
      { name: "Sumsung A14", price: 17500, facts: { condition: "New, sealed" } },
      { name: "Tecno Spark 20", price: 15800, facts: { brand: "Tecno", condition: "New, sealed" } },
      { name: "Redmi Note 13", price: 24500, facts: { condition: "New, sealed" } },
      { name: "Samsung 25W fast charger", price: 1500 },
      { name: "Oraimo powerbank 20000mAh", price: 2400, facts: { brand: "Oraimo" } },
      { name: "AirPods Pro 2", price: 14500, facts: { brand: "Apple" } },
      { name: "HP laptop 15 i5", price: 52000, facts: { brand: "HP", condition: "Refurbished" } },
    ],
  },
  {
    code: "hana-bags",
    name: "Hana Bags",
    kind: "clothes",
    area: "Bole",
    rating: [15, 73],
    items: [
      { name: "የቆዳ ቦርሳ", price: 1900, facts: { for: "Women" } },
      {
        name: "Ladies hand bag",
        price: 1600,
        options: ["Colour"],
        versions: [{ o: ["Brown"] }, { o: ["Black"] }],
      },
      {
        name: "Canvas backpack",
        price: 1350,
        options: ["Colour"],
        versions: [{ o: ["Green"] }, { o: ["Black"] }],
      },
      { name: "Laptop bag 15 inch", price: 1750 },
      { name: "Travel suitcase", price: 5400, stock: 0 },
    ],
  },
  {
    code: "mule-home",
    name: "Mule Home",
    kind: "general",
    area: "CMC",
    items: [
      { name: "Air fryer 5L", price: 7800, was: 9000, facts: { brand: "Philips" } },
      { name: "Coffee table", price: 6200 },
      { name: "Jebena set", price: 950 },
      { name: "LG fridge 260L", price: 41000, facts: { brand: "LG" } },
      { name: "Electric mitad", price: 5600 },
      { name: "Wall clock", price: 700 },
      { name: "ብርድ ልብስ", price: 1800, about: "Warm blanket, double size." },
      { name: "Shoe rack", price: 1300 },
      { name: 'TV stand 55"', price: 4800 },
      { name: "Smart TV 55 inch", price: 36000, facts: { brand: "Hisense" } },
    ],
  },
  {
    code: "addis-cars",
    name: "Addis Cars",
    kind: "cars",
    area: "Bole",
    items: [
      {
        name: "Toyota Vitz",
        price: 1850000,
        facts: {
          make: "Toyota",
          model: "Vitz",
          year: "2015",
          gearbox: "Automatic",
          fuel: "Petrol",
          condition: "Used, good",
        },
      },
      {
        name: "Toyota Corolla 2018",
        price: 2900000,
        facts: { make: "Toyota", model: "Corolla", year: "2018", gearbox: "Automatic", fuel: "Petrol" },
      },
      {
        name: "Suzuki Dzire",
        price: 2100000,
        facts: { make: "Suzuki", model: "Dzire", year: "2022", gearbox: "Manual", fuel: "Petrol" },
      },
      { name: "BYD Yuan Plus", price: 4200000, facts: { make: "BYD", year: "2024", fuel: "Electric" } },
    ],
  },
  {
    code: "easy-rental",
    name: "Easy Rental",
    kind: "car_rental",
    area: "Kazanchis",
    items: [
      {
        name: "Toyota Corolla with driver",
        price: 4500,
        unit: "day",
        facts: { make: "Toyota", driver: "With driver" },
      },
    ],
  },
  {
    code: "sara-homes",
    name: "Sara Homes",
    kind: "houses",
    area: "Bole",
    items: [
      {
        name: "Two bedroom apartment",
        price: 45000,
        unit: "month",
        facts: { for: "Rent", bedrooms: "2", place: "Bole", furnished: "Yes" },
      },
      { name: "Condominium near Meri", price: 5200000, facts: { for: "Sale", bedrooms: "3", place: "CMC" } },
      { name: "Villa with garden", price: 18500000, facts: { for: "Sale", bedrooms: "5", place: "Ayat" } },
      {
        name: "ባለ 2 መኝታ ቤት",
        price: 28000,
        unit: "month",
        facts: { for: "Rent", bedrooms: "2", place: "ሳር ቤት" },
      },
    ],
  },
  {
    code: "tsehay-beauty",
    name: "Tsehay Beauty",
    kind: "general",
    area: "Merkato",
    rating: [9, 41],
    items: [
      { name: "Sauvage perfume 100ml", price: 8900, facts: { brand: "Dior" } },
      { name: "ሽቶ 50ml", price: 1200 },
      { name: "Human hair wig", price: 12500 },
      { name: "Red lipstick", price: 450 },
      { name: "Shea butter cream", price: 650 },
    ],
  },
  {
    code: "buna-bet",
    name: "Buna Bet",
    kind: "general",
    area: "Kazanchis",
    items: [
      { name: "Yirgacheffe coffee 1kg", price: 950 },
      { name: "Green tea", price: 180 },
      { name: "ንጹህ ማር 1 ኪሎ", price: 600 },
      { name: "Berbere 1kg", price: 700, status: "hidden" },
    ],
  },
  {
    code: "closed-today",
    name: "Closed Today",
    kind: "clothes",
    area: "Bole",
    status: "paused",
    items: [{ name: "Paused sneakers", price: 1000 }],
  },
  {
    code: "not-open-yet",
    name: "Not Open Yet",
    kind: "clothes",
    area: "Bole",
    status: "setup",
    items: [{ name: "Early sneakers", price: 1000 }],
  },
];

export async function makeMarket(owner: User, market: MarketShop[] = MARKET) {
  const ids = new Map<string, number>();
  const made = new Map<string, string>();
  for (const s of market) {
    const [shop] = await db
      .insert(shops)
      .values({
        code: s.code,
        name: s.name,
        type: s.kind,
        status: s.status ?? "open",
        area: s.area,
        city: s.city ?? "Addis Ababa",
        pickupEnabled: true,
        pickupAddress: s.area,
        ratingCount: s.rating?.[0] ?? 0,
        ratingTotal: s.rating?.[1] ?? 0,
        verifiedAt: s.verified ? new Date() : null,
      })
      .returning();
    const shopId = trustedShopId(shop!.id);
    ids.set(s.code, shop!.id);
    await db.insert(shopCodes).values({ code: s.code, shopId });
    await db.insert(shopMembers).values({ shopId, userId: owner.id, role: "owner" });
    const [branch] = await db.insert(branches).values({ shopId, name: "Main", isDefault: true }).returning();
    const own = new Map<string, number>();
    for (const name of new Set(s.items.flatMap((i) => i.cat ?? []))) {
      const [c] = await db.insert(categories).values({ shopId, name }).returning();
      own.set(name, c!.id);
    }
    for (const i of s.items) {
      const publicId = newProductPublicId();
      const [p] = await db
        .insert(products)
        .values({
          shopId,
          publicId,
          categoryId: i.cat ? own.get(i.cat)! : null,
          name: i.name,
          nameAm: i.nameAm,
          searchText: productSearchText(i.name, i.facts),
          description: i.about,
          facts: i.facts ?? {},
          optionNames: i.options ?? [],
          priceUnit: i.unit ?? "item",
          status: i.status ?? "active",
          publishedAt: new Date(),
        })
        .returning();
      made.set(i.name, publicId);
      for (const v of i.versions ?? [{ o: [] as string[] }]) {
        const price = "price" in v && v.price ? v.price : i.price;
        const was = ("was" in v ? v.was : undefined) ?? i.was;
        const [row] = await db
          .insert(variants)
          .values({
            shopId,
            productId: p!.id,
            options: v.o,
            priceSantim: price * 100,
            wasPriceSantim: was ? was * 100 : null,
            discountSince: was ? new Date() : null,
          })
          .returning();
        await db.insert(variantStock).values({
          shopId,
          variantId: row!.id,
          branchId: branch!.id,
          onHand: ("stock" in v ? v.stock : undefined) ?? i.stock ?? 5,
        });
      }
      if (i.photo) await db.insert(productPhotos).values({ shopId, productId: p!.id, url: i.photo, sort: 0 });
    }
  }
  return { shopIds: ids, publicIds: made };
}
