/** Times the main buyer and staff queries one at a time on yenestore_perf (R4/R5). */
import { trustedShopId } from "../../src/db/scope";
if (!/^postgres(ql)?:\/\/[^@/?#]*@(127\.0\.0\.1|localhost)(:\d+)?\/yenestore_perf$/.test(process.env.DATABASE_URL ?? ""))
  throw new Error("refusing: the perf database on this machine only");
const { marketHome, marketSearch, similarItems, marketShops } =
  await import("../../src/services/marketplace");
const { listProducts, getProduct } = await import("../../src/services/catalogue");
const { shopReviews } = await import("../../src/services/reviews").catch(() => ({ shopReviews: undefined }));
const { db } = await import("../../src/db");
const { sql } = await import("drizzle-orm");

const shopId = trustedShopId(7);
const [{ public_id: pid }] = (await db.execute(
  sql`select public_id from products where shop_id = 7 limit 1`,
)) as unknown as Array<{ public_id: string }>;
async function time(label: string, f: () => Promise<unknown>) {
  await f(); // warm
  const runs: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    await f();
    runs.push(performance.now() - t);
  }
  runs.sort((a, b) => a - b);
  console.log(label.padEnd(34), `median ${runs[2]!.toFixed(1)} ms`);
}
await time("marketHome", () => marketHome());
await time("marketShops", () => marketShops({}));
await time("marketSearch 'iphone'", () => marketSearch("iphone"));
await time("similarItems", () => similarItems(shopId, pid, "market"));
await time("listProducts (one shop)", () => listProducts(shopId));
await time("getProduct", () => getProduct(shopId, pid));
if (shopReviews) await time("shopReviews", () => (shopReviews as (s: unknown) => Promise<unknown>)(shopId));
process.exit(0);
