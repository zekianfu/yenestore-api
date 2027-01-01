/**
 * The computer version (yenestore.net/manage): signing in without a password.
 *
 *   1. The browser asks for a code (startLogin) and shows it as a QR code with a number beside it.
 *   2. The phone opens it in Telegram, where the person is already known, and they pick the number
 *      their computer shows (approveLogin). A wrong number ends the code: someone who was sent a
 *      stranger's code can't wave it through without looking.
 *   3. The browser, which alone holds the secret, gets its session (checkLogin).
 *
 * That session opens the shop's own pages only (mayOpen), never lives longer than 12 hours, and
 * ends at once when it is signed out here, or from the phone.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { db } from "../db";
import { computerLogins, shopCodes, shopMembers, shops } from "../db/schema";
import { trustedShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { both } from "../lib/say";
import { issueSession, SESSION_MAX_SECONDS, type SessionClaims } from "../lib/session";
import { computerLink, manageLink } from "../lib/start-param";
import { planAllowsTools } from "./billing";
import { qrDataUrl } from "./manage-setup";
import { queueMessage } from "./queue";

/** How long a code can be scanned. */
export const CODE_SECONDS = 180;
/** After approval the browser may ask again for this long (a dropped answer on a weak line). */
const PICKUP_SECONDS = 120;

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const since = (seconds: number) => sql`now() - make_interval(secs => ${seconds})`;
const gone = () => new ApiError(404, "not_found", "This code is over. Make a new one on the computer.");

/** "Chrome on Windows": enough to recognise one's own computer. */
export function deviceOf(agent: string | undefined): string {
  const a = agent ?? "";
  const browser = /Edg\//.test(a)
    ? "Edge"
    : /OPR\//.test(a)
      ? "Opera"
      : /Firefox\//.test(a)
        ? "Firefox"
        : /Chrome\//.test(a)
          ? "Chrome"
          : /Safari\//.test(a)
            ? "Safari"
            : "Browser";
  const system = /Windows/.test(a)
    ? "Windows"
    : /iPhone|iPad/.test(a)
      ? "iPhone or iPad"
      : /Android/.test(a)
        ? "Android"
        : /Mac OS X/.test(a)
          ? "Mac"
          : /CrOS/.test(a)
            ? "Chromebook"
            : /Linux/.test(a)
              ? "Linux"
              : "";
  return system ? `${browser} on ${system}` : browser;
}

export async function startLogin(agent: string | undefined) {
  // Codes nobody approved are of no use a day later.
  await db
    .delete(computerLogins)
    .where(and(isNull(computerLogins.approvedAt), lt(computerLogins.createdAt, since(86_400))));
  const code = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const number = randomInt(10, 100);
  await db.insert(computerLogins).values({
    codeHash: hash(code),
    secretHash: hash(secret),
    number,
    device: deviceOf(agent),
  });
  return {
    secret,
    number,
    qr: await qrDataUrl(computerLink(env.TELEGRAM_BOT_USERNAME, code)),
    seconds: CODE_SECONDS,
  };
}

/** What the browser asks every two seconds: still waiting, over, or signed in. */
export async function checkLogin(secret: string) {
  const [row] = await db
    .select({
      id: computerLogins.id,
      userId: computerLogins.userId,
      approvedAt: computerLogins.approvedAt,
      endedAt: computerLogins.endedAt,
      open: sql<boolean>`${computerLogins.createdAt} > ${since(CODE_SECONDS)}`,
      pickup: sql<boolean>`coalesce(${computerLogins.approvedAt} > ${since(PICKUP_SECONDS)}, false)`,
    })
    .from(computerLogins)
    .where(eq(computerLogins.secretHash, hash(secret)));
  if (!row || row.endedAt) return { state: "over" as const };
  if (!row.approvedAt || !row.userId) return { state: row.open ? ("waiting" as const) : ("over" as const) };
  if (!row.pickup) return { state: "over" as const };
  const session = issueSession(
    { uid: row.userId, auth: Math.floor(row.approvedAt.getTime() / 1000), pc: row.id },
    env.SESSION_SECRET,
  );
  return { state: "ready" as const, userId: row.userId, ...session };
}

const waiting = (code: string) =>
  and(
    eq(computerLogins.codeHash, hash(code)),
    isNull(computerLogins.approvedAt),
    isNull(computerLogins.endedAt),
    sql`${computerLogins.createdAt} > ${since(CODE_SECONDS)}`,
  );

/** What the phone shows: which computer, and three numbers to pick from. */
export async function loginAsked(code: string) {
  const [row] = await db
    .select({ number: computerLogins.number, device: computerLogins.device })
    .from(computerLogins)
    .where(waiting(code));
  if (!row) throw gone();
  // The same three each time, so opening the page again doesn't give the right one away.
  const mix = createHash("sha256").update(`numbers:${code}`).digest();
  const numbers = [row.number];
  for (let i = 0; numbers.length < 3; i++) {
    const n = 10 + ((mix[i % 32]! + i) % 90);
    if (!numbers.includes(n)) numbers.push(n);
  }
  return { device: row.device, numbers: numbers.sort((a, b) => a - b) };
}

export async function approveLogin(
  user: { id: number; canMessage: boolean },
  code: string,
  number: number,
): Promise<{ device: string }> {
  const [member] = await db
    .select({ shopId: shopMembers.shopId })
    .from(shopMembers)
    .innerJoin(shops, eq(shops.id, shopMembers.shopId))
    .where(and(eq(shopMembers.userId, user.id), isNull(shops.deletedAt)))
    .limit(1);
  if (!member) throw new ApiError(403, "forbidden", "The computer version is for people who run a shop.");
  const right = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: computerLogins.id, number: computerLogins.number, device: computerLogins.device })
      .from(computerLogins)
      .where(waiting(code))
      .for("update");
    if (!row) throw gone();
    if (row.number !== number) {
      await tx
        .update(computerLogins)
        .set({ endedAt: sql`now()` })
        .where(eq(computerLogins.id, row.id));
      return null;
    }
    await tx
      .update(computerLogins)
      .set({ userId: user.id, approvedAt: sql`now()` })
      .where(eq(computerLogins.id, row.id));
    if (user.canMessage)
      await queueMessage(tx, {
        chatId: user.id,
        text: both(
          `You signed in to Yene Store on a computer: ${row.device}.\n\nWasn't this you? Open Yene Store, then Menu, Settings, Computers, and sign it out.`,
          `በኮምፒውተር ወደ የኔ ስቶር ገብተዋል፦ ${row.device}።\n\nእርስዎ አይደሉም? የኔ ስቶርን ይክፈቱ፤ ሜኑ፣ ቅንብሮች፣ ኮምፒውተሮች ውስጥ ገብተው ያስወጡት።`,
        ),
        dedupeKey: `computer${row.id}`,
      });
    return row.device;
  });
  // Said after the save, so the wrong try really ends the code.
  if (right === null)
    throw new ApiError(409, "conflict", "That isn't the number on the computer. Make a new code there.");
  return { device: right };
}

// ── While signed in ──────────────────────────────────────────

/**
 * What a computer's session can reach: the shop's own pages, its preview, and who is signed in.
 * People, payments and the shop's plan stay on the phone.
 */
export function mayOpen(method: string, path: string): boolean {
  if (/^\/v1\/manage\/[^/]+\/(team|billing|ads|verify)(\/|$)/.test(path)) return false;
  if (path.startsWith("/v1/manage/")) return true;
  if (path === "/v1/computers/this") return true;
  if (path === "/v1/me/language") return method === "PUT";
  return (
    method === "GET" &&
    (path === "/v1/me" ||
      path === "/v1/kinds" ||
      path === "/v1/switches" ||
      path === "/v1/verify-rules" ||
      /^\/v1\/shops\/[^/]+(\/products.*|\/front\/[^/]+|\/follow)?$/.test(path))
  );
}

/** Refuses a computer that was signed out, a page it may not open, and a shop whose plan lacks it. */
export async function checkComputer(claims: SessionClaims, method: string, path: string) {
  const [row] = await db
    .select({ id: computerLogins.id })
    .from(computerLogins)
    .where(
      and(
        eq(computerLogins.id, claims.pc!),
        eq(computerLogins.userId, claims.uid),
        isNotNull(computerLogins.approvedAt),
        isNull(computerLogins.endedAt),
      ),
    );
  if (!row) throw new ApiError(401, "unauthorized", "This computer was signed out.");
  if (!mayOpen(method, path)) throw new ApiError(403, "forbidden", "Do this in Yene Store on your phone.");
  const code = /^\/v1\/manage\/([^/]+)/.exec(path)?.[1];
  if (!code) return;
  const [shop] = await db.select({ id: shopCodes.shopId }).from(shopCodes).where(eq(shopCodes.code, code));
  // An unknown shop is answered by the page itself, like anywhere else.
  if (shop && !(await planAllowsTools(trustedShopId(shop.id))))
    throw new ApiError(403, "plan_limit", "The computer version comes with a bigger plan.");
}

const signedIn = (userId: number) =>
  and(
    eq(computerLogins.userId, userId),
    isNull(computerLogins.endedAt),
    sql`${computerLogins.approvedAt} > ${since(SESSION_MAX_SECONDS)}`,
  );

export async function myComputers(userId: number) {
  return db
    .select({ id: computerLogins.id, device: computerLogins.device, since: computerLogins.approvedAt })
    .from(computerLogins)
    .where(signedIn(userId))
    .orderBy(desc(computerLogins.approvedAt))
    .limit(20);
}

/** Signs out one computer, or every one of this person's. */
export async function endComputers(userId: number, id?: number) {
  const rows = await db
    .select({ id: computerLogins.id })
    .from(computerLogins)
    .where(and(signedIn(userId), id === undefined ? undefined : eq(computerLogins.id, id)));
  if (rows.length === 0) return;
  await db
    .update(computerLogins)
    .set({ endedAt: sql`now()` })
    .where(
      inArray(
        computerLogins.id,
        rows.map((r) => r.id),
      ),
    );
}

/** "See it on my phone": the bot sends a button that opens the shop page editor there. */
export async function pageToPhone(
  user: { id: number; canMessage: boolean },
  shop: { name: string; code: string },
) {
  if (!user.canMessage)
    throw new ApiError(
      409,
      "conflict",
      "Yene Store can't write to you yet. On your phone, open Yene Store, then Shop, then Shop page.",
    );
  await queueMessage(db, {
    chatId: user.id,
    text: both(`The page of ${shop.name}, as you have it now.`, `የ${shop.name} ገጽ፣ አሁን እንዳዘጋጁት።`),
    buttons: [
      [
        {
          text: both("See it", "ይመልከቱት"),
          url: `${manageLink(env.TELEGRAM_BOT_USERNAME, shop.code)}_page`,
        },
      ],
    ],
    // One a minute is plenty, however often the button is pressed.
    dedupeKey: `pagephone${user.id}:${shop.code}:${Math.floor(Date.now() / 60_000)}`,
  });
}
