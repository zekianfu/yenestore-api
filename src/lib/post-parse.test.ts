import { describe, expect, it } from "vitest";
import { readPost } from "./post-parse";

/** [post, name, ETB (null: none it can be sure of), sizes] */
type Row = [post: string, name: string, etb: number | null, sizes?: string];
const check = (rows: Row[]) =>
  it.each(rows)("%j", (post, name, etb, sizes = "") => {
    const r = readPost(post);
    expect([r.name, r.priceSantim === null ? null : r.priceSantim / 100, r.sizes.join(",")]).toEqual([
      name,
      etb,
      sizes,
    ]);
    // Every mark is a real part of the post, in order, and none covers another.
    r.marks.forEach((m, i) => {
      expect(m.to).toBeGreaterThan(m.from);
      expect(post.slice(m.from, m.to).trim()).not.toBe("");
      if (i) expect(m.from).toBeGreaterThanOrEqual(r.marks[i - 1]!.to);
    });
  });

describe("posts in English", () => {
  check([
    [
      "Habesha kemis ✨ new\nSize S to XL\nPrice 3,200 birr\n☎️ 0911 000 014",
      "Habesha kemis",
      3200,
      "S,M,L,XL",
    ],
    [
      "🔥🔥 NEW ARRIVAL 🔥🔥\nNike Air Max 270\nSize: 40, 41, 42, 43\nPrice: 4500 ETB\nCall 0911223344 / 0922334455\n@nikeaddis\nhttps://t.me/nikeaddis",
      "Nike Air Max 270",
      4500,
      "40,41,42,43",
    ],
    ["Leather wallet 950 birr", "Leather wallet", 950],
    ["3,200 birr Habesha kemis", "Habesha kemis", 3200],
    ["ETB 1,350 Tote, tan", "Tote, tan", 1350],
    ["Hoodie S/M/L/XL 1800br", "Hoodie", 1800, "S,M,L,XL"],
    ["Hoodie, 2XL only, 1800br", "Hoodie", 1800, "XXL"],
    ["Kids shoes\nsize 28-35\n1,200/=", "Kids shoes", 1200, "28,29,30,31,32,33,34,35"],
    ["Habesha kemis size 38,39,40 price 3.200 birr", "Habesha kemis", 3200, "38,39,40"],
    ["Mens suit 46/48/50/52 — 7,900 ETB", "Mens suit", 7900, "46,48,50,52"],
    ["Adidas Samba\n🏷 5,600\n📏 41 42 43\n🚚 Delivery available", "Adidas Samba", 5600, "41,42,43"],
    ["Wedding dress size 42 850 birr", "Wedding dress", 850, "42"],
    ["Dress\nSize: free size\nPrice: 1,750birr", "Dress", 1750],
    ["Sunglasses 😎\n\n850\n\nInbox @kidus_fashion", "Sunglasses", 850],
    ["Name: Leather tote\nColour: brown\nprice=1200 birr", "Leather tote", 1200],
    ["Office chair, 20% discount\nPrice: 7,500 Br", "Office chair", 7500],
    ["Price 12k birr Canon camera", "Canon camera", 12_000],
    ["2023 Toyota Corolla\nPrice 4.2 million birr", "2023 Toyota Corolla", 4_200_000],
    ["Order now! 0911000001\nLipstick set of 6\n900 birr", "Lipstick set of 6", 900],
    ["#habesha #kemis\nHabesha kemis for kids\nprice 1,800", "Habesha kemis for kids", 1800],
    ["#sneakers 2,100 birr", "sneakers", 2100],
    ["Earrings 149.50 birr", "Earrings", 149.5],
  ]);
});

describe("posts in Amharic", () => {
  check([
    ["ነጠላ፣ ነጭ እና ወርቅ\nዋጋ 900 ብር", "ነጠላ፣ ነጭ እና ወርቅ", 900],
    [
      "አዲስ የገባ\n👗 የሴቶች ቀሚስ\nሳይዝ፦ M, L, XL\nዋጋ፦ 2,500 ብር\n📞 0912345678\nአድራሻ፦ ቦሌ መድሃኔዓለም",
      "የሴቶች ቀሚስ",
      2500,
      "M,L,XL",
    ],
    ["ሳምሰንግ A54 128GB ዋጋ 32000ብር ስልክ 0911-22-33-44", "ሳምሰንግ A54 128GB", 32_000],
    ["የወንዶች ጫማ\nቁጥር 40-44\nዋጋ ፫ሺ ብር", "የወንዶች ጫማ", 3000, "40,41,42,43,44"],
    ["የወንዶች ጫማ\nዋጋ ፴፪፻ ብር", "የወንዶች ጫማ", 3200],
    ["ጋቢ\nዋጋ ፪፻፶ ብር", "ጋቢ", 250],
    ["ምንጣፍ ፼፭፻ ብር", "ምንጣፍ", 10_500],
    ["Red sneakers\n40 እስከ 42\nዋጋ 4,100 ብር", "Red sneakers", 4100, "40,41,42"],
    ["የሴቶች ጫማ ከ37-41\n1,800 ብር\nስልክ፡ 0911 22 33 44", "የሴቶች ጫማ", 1800, "37,38,39,40,41"],
    ["ሽቶ 3ሺ 500 ብር", "ሽቶ", 3500],
    ["የቡና ማሽን\nዋጋ ፡ 18,500.00 ብር", "የቡና ማሽን", 18_500],
    ["የአልጋ ልብስ\nበ 2,200 ብር ብቻ", "የአልጋ ልብስ", 2200],
    ["ጃኬት M L XL 2800 ብር", "ጃኬት", 2800, "M,L,XL"],
    ["Toyota Vitz 2008\n1.5 ሚሊዮን ብር\n0911000000", "Toyota Vitz 2008", 1_500_000],
    ["ጠረጴዛ 120cm x 60cm\nዋጋ 6,500", "ጠረጴዛ 120cm x 60cm", 6500],
  ]);
});

describe("numbers that are not the price", () => {
  check([
    [
      "iPhone 13 Pro 256GB\nBattery 89%\nPrice 78,000 Birr\nContact: +251 91 122 3344",
      "iPhone 13 Pro 256GB",
      78_000,
    ],
    [
      "Dell Latitude 7490\nCore i7 8th gen\n16GB RAM 512GB SSD\n14 inch\n💰45,000 birr\nt.me/dellshop",
      "Dell Latitude 7490",
      45_000,
    ],
    ["✅ Xiaomi Redmi Note 12\n✅ 8GB/256GB\n✅ 24,500 ብር\n✅ ዋስትና 1 ዓመት", "Xiaomi Redmi Note 12", 24_500],
    ["Free delivery over 5,000 birr!\nCoffee maker\nPrice 6,800 birr", "Coffee maker", 6800],
    ["Curtains 2.5m wide, 1,900 birr, delivery 200 birr", "Curtains 2.5m wide", 1900],
    ["ምጣድ\nዋጋ 3,400 ብር\nማድረሻ 150 ብር", "ምጣድ", 3400],
    ["Sofa\n32,000 birr\ndeposit 5,000 birr", "Sofa", 32_000],
    ["Blender, 5 speed, 1500W, 4,200 birr. Free delivery in Bole", "Blender, 5 speed, 1500W", 4200],
    ["Baby clothes 0-6 months\n600 birr", "Baby clothes 0-6 months", 600],
    ["Milk 1L 120 birr", "Milk 1L", 120],
    ["Smart watch\nPrice: 2,800 birr (fixed)\nTel 0944556677, 011 551 2233", "Smart watch", 2800],
    // What is paid besides the item (review of 2 January 2027).
    ["Shoes\nPrice: 3200\n150 birr for delivery", "Shoes", 3200],
    ["ጫማ\nዋጋ 3200\nለክልል 200 ብር", "ጫማ", 3200],
    ["ጫማ\nዋጋ፦ 4,500\nአዲስ አበባ ውስጥ በ150 ብር እናደርሳለን", "ጫማ", 4500],
    ["Shoes\n💵 2800\nTransport fee 200 ETB", "Shoes", 2800],
    ["Laptop\nPrice: 45000\nFree bag worth 1500 birr", "Laptop", 45_000],
    ["Samsung tablet, code 10234, 9,500 birr", "Samsung tablet, code 10234", 9500],
    // The old price is never today's.
    ["Was 4,000 birr, now 3,200 birr\nSummer dress", "Summer dress", 3200],
    ["Ladies bag\nOld price 2,500 birr\nNew price 1,900 birr", "Ladies bag", 1900],
    ["ቦርሳ\nከ4000 ብር ወደ 3200 ብር", "ቦርሳ", 3200],
    ["ዋጋ 1,200 ብር የነበረ አሁን 950 ብር\nሻርፕ", "ሻርፕ", 950],
  ]);
  it("what Telegram shows crossed out", () => {
    const post = "Coat\n4,000 birr\n3,200 birr";
    expect(readPost(post).priceSantim).toBeNull();
    expect(readPost(post, [[5, 15]]).priceSantim).toBe(320_000);
  });
});

describe("no price it can be sure of", () => {
  it.each([
    ["Jeans\nS 1200 birr\nL 1500 birr", true],
    ["Price: 1,500 - 2,000 birr\nBlankets", true],
    ["from 500 birr\nT-shirts", true],
    ["ቲሸርት ከ500 ብር ጀምሮ", true],
    ["2 for 500 birr\nSocks", true],
    // Two amounts, and nothing says which is the item's.
    ["Shoes\nዋጋ 3200\nማስያዣ 200 ብር", true],
    ["Laptop\nPrice: 45000\nmouse pad 1500 birr", true],
    ["Shoes\nPrice: 3200\nDiscount 200 birr", true],
    ["Shoes\nPrice 12,00 birr", true],
    ["Handbag small 900, big 1,300 birr", true],
    ["Shoes $35", false],
    ["Gold ring, call for the price", false],
    ["Nike shoes 41", false],
    ["Happy new year to all our customers!", false],
    ["እንኳን አደረሳችሁ", false],
  ])("%j", (post, unsure) => {
    expect(readPost(post)).toMatchObject({ priceSantim: null, unsure });
  });
  it("words that sell nothing have no name either", () => {
    for (const post of ["Happy new year to all our customers!", "እንኳን አደረሳችሁ", "😍😍😍", "", "0911223344"])
      expect(readPost(post).name).toBe("");
  });
});

describe("left out", () => {
  const out = (post: string) => {
    const r = readPost(post);
    return r.marks.filter((m) => m.kind === "left").map((m) => post.slice(m.from, m.to));
  };
  it("phone numbers however they are written", () => {
    for (const n of [
      "0911223344",
      "0911 22 33 44",
      "0911-22-33-44",
      "09 11 22 33 44",
      "+251911223344",
      "+251 91 122 3344",
      "+251-911-223344",
      "251911223344",
      "0711223344",
      "011 551 2233",
      "0911.22.33.44",
    ])
      expect(out(`Bag\n500 birr\n${n}`), n).toEqual([n]);
  });
  it("names, links and addresses, also in the name's own line", () => {
    const post = "Bag from @hana_bags, see www.hanabags.com/new or hana@gmail.com\n500 birr\nt.me/hanabags";
    expect(out(post)).toEqual(["@hana_bags", "www.hanabags.com/new", "hana@gmail.com", "t.me/hanabags"]);
    expect(readPost(post).name).not.toMatch(/hana|www|@/i);
  });
  it("never a price", () => {
    expect(out("Car\n1,250,000 birr\n2,350,000 birr")).toEqual([]);
  });
});

it("is quick, whatever is written", () => {
  for (const bad of [
    "1 ",
    "S,",
    "0911 ",
    "a.",
    "ብር",
    "- ",
    "size ",
    "1,111",
    " ",
    "price ",
    "፫፻",
    "@a.",
    "40-",
  ]) {
    const from = Date.now();
    readPost(bad.repeat(Math.ceil(4096 / bad.length)));
    expect(Date.now() - from, bad).toBeLessThan(500);
  }
});
it("a long description gives a short name", () => {
  const r = readPost(
    `Comfortable cotton bed sheet with two pillow covers, made in Turkey and very soft\n1,500 birr`,
  );
  expect(r.name).toBe("Comfortable cotton bed sheet");
  expect(readPost(`${"word ".repeat(200)}\n100 birr`).name.length).toBeLessThanOrEqual(120);
});
it("doesn't take “ask us for the price” for a name", () => {
  expect(readPost("New arrival\nAsk us for the price")).toMatchObject({ name: "", priceSantim: null });
});
