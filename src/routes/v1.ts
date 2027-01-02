import { Hono, type Context } from "hono";
import { z } from "zod";
import { env, shortLinkBase } from "../env";
import { log } from "../lib/logger";
import { ApiError } from "../lib/errors";
import { clientIp, rateLimit, sharedRateLimit } from "../lib/rate-limit";
import { scrubClientText } from "../lib/client-errors";
import { issueSession } from "../lib/session";
import { parseStartParam, shortHomeLink, shortProductLink, shortShopLink } from "../lib/start-param";
import { InitDataError, verifyInitData } from "../lib/telegram/init-data";
import { verifySignedContact } from "../lib/telegram/contact";
import { requireSession, type AuthEnv } from "../middleware/auth";
import { decideCount } from "../services/bans";
import { teamProblemCount } from "../services/order-problems";
import { thingsToCheck } from "../services/things";
import { body, paperResponse, positiveInt } from "./helpers";
import { market } from "./market";
import { getSearchListing, setSearchListing } from "../services/seo";
import {
  changeChannel,
  connectState,
  decidePost,
  disconnect,
  listChannels,
  listPosts,
  noteAuctionVisit,
  noteVisit,
  postFollow,
  postHosted,
  postItem,
  startConnect,
} from "../services/channels";
import { dealsToCheck } from "../services/deals";
import { earnPercent, noteShared } from "../services/earn";
import { getProduct, listCategories, listProducts, priceCart } from "../services/catalogue";
import {
  buyerOrdersEverywhere,
  marketHome,
  marketSearch,
  marketShops,
  showsOtherShops,
  similarItems,
} from "../services/marketplace";
import { find, findFilters, itemHas, readAddress } from "../services/find";
import { countOpened } from "../services/find-stats";
import { homeExtras, searchStart, suggest } from "../services/find-suggest";
import {
  clearHistory,
  forYou,
  hideFromForYou,
  recordSearch,
  recordView,
  setPersonalised,
} from "../services/foryou";
import {
  adminKinds,
  allKinds,
  createKind,
  KIND_ICONS,
  kindOf,
  publicKind,
  updateKind,
} from "../services/kinds";
import { createRequest, markRequestHandled, myRequests, shopRequests } from "../services/requests";
import {
  alertAreas,
  createAlert,
  deleteAlert,
  getAlert,
  listAlerts,
  renewAlert,
  updateAlert,
} from "../services/alerts";
import {
  adminShopReviews,
  createReview,
  manageReviews,
  ratingOf,
  replyToReview,
  setReviewHidden,
  shopReviews,
} from "../services/reviews";
import {
  buyerOrder,
  buyerOrders,
  cancelByBuyer,
  changeStatus,
  lastDeliveryZone,
  markReceivedByBuyer,
  orderForKey,
  type OrderStatus,
  placeOrder,
  staffOrder,
  staffOrders,
  todaySummary,
} from "../services/orders";
import {
  activeZones,
  membershipsOf,
  publicShop,
  requireMember,
  resolveShop,
  resolveVisibleShop,
  shopById,
} from "../services/shops";
import { deleteShop, platformDeleteProduct } from "../services/shop-delete";
import {
  clearSavedAddress,
  getUser,
  setLanguage,
  setVerifiedPhone,
  upsertTelegramUser,
} from "../services/users";
import {
  catalogueSetup,
  createCategory,
  createProduct,
  deleteProduct,
  manageProduct,
  manageProducts,
  runningLow,
  updateProduct,
} from "../services/manage-catalogue";
import { getDelivery, updateDelivery } from "../services/manage-delivery";
import { getLook, updateLook } from "../services/manage-look";
import {
  changeCode,
  checkCode,
  getContact,
  getPolicies,
  getSetup,
  getShareKit,
  openShop,
  resendShareKit,
  updateContact,
  updatePolicies,
} from "../services/manage-setup";
import { getPause, pauseShop, resumeShop } from "../services/manage-pause";
import { blockOrderBuyer, listShopBlocks, orderBuyerBlock, removeShopBlock } from "../services/manage-blocks";
import {
  createApplicationUpload,
  getApplication,
  saveApplication,
  submitApplication,
} from "../services/apply";
import {
  acceptInvite,
  cancelInvite,
  changeRole,
  createInvite,
  getTeam,
  previewInvite,
  removeMember,
} from "../services/manage-team";
import {
  createReceiptUpload,
  createUpload,
  IMAGE_TYPES,
  readPaper,
  type ImageType,
  mediaUrl,
} from "../services/storage";
import { parseRange, queueReportFile, report } from "../services/admin-reports";
import {
  AD_PLACES,
  adDetail,
  approveAd,
  changeAdTime,
  createAd,
  createHouseBanner,
  listAds,
  recordTap,
  rejectAd,
  setAdSettings,
  shopAds,
  stopAd,
} from "../services/ads";
import { prepareShare, shareImage } from "../services/share";
import {
  acceptStaffInvite,
  cancelStaffInvite,
  createStaffInvite,
  listRecord,
  listStaff,
  previewStaffInvite,
  removeStaff,
  setStaffRole,
  type RecordFilter,
} from "../services/admin-staff";
import { PAID_TOOLS, PLATFORM_ROLES } from "../db/schema";
import { trustedShopId, type ShopId } from "../db/scope";
import {
  ALL_STAFF,
  dashboard,
  listShops,
  platformRoleOf,
  setShopStatus,
  shopDetail,
  type ShopFilter,
} from "../services/admin-shops";
import {
  adminOrder,
  blockBuyer,
  blockPhone,
  buyerDetail,
  listAllOrders,
  listBlocks,
  isJoined,
  listBuyers,
  removeBlock,
  unblockBuyer,
  type OrderFilter,
} from "../services/admin-orders";
import { ENTRY_CATEGORIES, type PlatformRole } from "../db/schema";
import {
  addEntry,
  entryList,
  entryReceiptKey,
  homePage,
  moneyPage,
  moneySettings,
  periodOf,
  repeats,
  saveMoneySettings,
  seesProfit,
  setCosts,
  stockArrived,
  stockPage,
  stopRepeat,
  voidEntry,
  salesByDay,
} from "../services/money";
import {
  creditBook,
  creditPerson,
  creditTotals,
  giveCredit,
  receivePayment,
  remind,
  voidMove,
} from "../services/credit";
import { closeDay, dayPage, saleDetail, sell, voidSale } from "../services/shop-sales";
import { queueShopReport, shopReportFile } from "../services/shop-report";
import {
  approveRequest,
  askForMore,
  declineRequest,
  getRequest,
  listRequests,
  previewLink,
  requestPaper,
  requirePlatform,
} from "../services/admin-applications";
import { isOn, listSwitches, offSwitches, requireOn, setSwitch, SWITCHES } from "../services/switches";
import { AUDIENCES, listBroadcasts, sendBroadcast } from "../services/admin-messages";
import { allSettings, SETTING_KEYS, setSetting, supportContact } from "../services/settings";
import { deleteAccount } from "../services/account";
import {
  allowProduct,
  closeReport,
  createReport,
  getReport,
  hideReportedProduct,
  listReports,
  openReportCount,
} from "../services/reports";
import {
  follow,
  followState,
  myFollowing,
  ownerFollowers,
  postToFollowers,
  setFollowPrefs,
  unfollow,
} from "../services/follows";
import { REPORT_REASONS } from "../db/schema";
import {
  applyVerify,
  approveVerify,
  declineVerify,
  getVerifyRequest,
  getVerifyRules,
  listVerifyRequests,
  ownerVerify,
  pendingVerifyCount,
  removeVerify,
  setVerifyRules,
} from "../services/verify";
import { clearSiteCache } from "./short";
import { retryJob, retryMessage, stuckCount, stuckWork } from "../services/admin-health";
import { db } from "../db";
import { CUSTOMER_FILTERS, customer, customerCount, customerList } from "../services/customers";
import { addDiscount, changeDiscount, hasDiscounts, listDiscounts, useDiscount } from "../services/discounts";
import {
  approveLogin,
  checkLogin,
  endComputers,
  loginAsked,
  myComputers,
  pageToPhone,
  startLogin,
} from "../services/computer";
import {
  addItems,
  itemsFile,
  MAX_CHANGES,
  MAX_NEW,
  productCount,
  saveSheet,
  showItem,
} from "../services/sheet";
import {
  dropSame,
  easyToFind,
  hideSearch,
  ownerSearches,
  sameAs,
  sameGroups,
  saveEasyToFind,
  saveSame,
  staffSearches,
  tellShops,
} from "../services/find-team";
import { frontItems, pageEditor, publishPage, resetPage, savePage, shopFront } from "../services/shop-page";
import {
  confirmPayment,
  getBilling,
  listPayments,
  listPlans,
  markNotReceived,
  markRefunded,
  MONTH_CHOICES,
  paymentDetail,
  paymentsToCheck,
  paymentReceiptKey,
  payMethods,
  rejectPayment,
  savePlan,
  setBilling,
  setShopBilling,
  shopBilling,
  submitPlanPayment,
} from "../services/billing";

/** A shop kind's key (shop_kinds.key); whether it exists is checked where it matters. */
const kindKey = z.string().regex(/^[a-z][a-z0-9_]{0,23}$/);
/** A kind field's key: camelCase, as made from its name ("sizeGuide", "engineSize"). */
// Older field keys may start with a digit; cleanKind keeps only keys the kind already has.
const fieldKeyRule = z.string().regex(/^[A-Za-z0-9_]{1,24}$/);

/** Path values: a malformed one is simply "not found", never a server error. */
const codeParam = (c: Context) => {
  const code = c.req.param("code") ?? "";
  if (!/^[a-z0-9-]{3,30}$/.test(code)) throw new ApiError(404, "not_found", "Shop not found.");
  return code;
};
const numberParam = (c: Context) => {
  const n = positiveInt.safeParse(c.req.param("number"));
  if (!n.success) throw new ApiError(404, "not_found", "Order not found.");
  return n.data;
};
const orderIdParam = (c: Context) => {
  const id = c.req.param("publicId") ?? "";
  if (!/^[A-Za-z0-9]{10}$/.test(id)) throw new ApiError(404, "not_found", "Order not found.");
  return id;
};

export const v1 = new Hono<AuthEnv>();

// ── Session ──────────────────────────────────────────────────

/** Exchanges Telegram's signed initData (at most 1 hour old) for an API session. */
v1.post("/session", async (c) => {
  const limited = rateLimit(`session:${clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS)}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many attempts. Please wait a moment.");

  const { initData } = await body(c, z.object({ initData: z.string().min(1).max(8192) }));
  let verified;
  try {
    verified = verifyInitData(initData, env.TELEGRAM_BOT_TOKEN, {
      maxAgeSeconds: env.INIT_DATA_MAX_AGE_SECONDS,
    });
  } catch (err) {
    const expired = err instanceof InitDataError && err.code === "expired";
    // Only the reason, never the data: it says whether Telegram sent old or wrongly signed data.
    log.warn("sign-in refused", {
      reason: err instanceof InitDataError ? err.code : "unknown",
      ...(err instanceof InitDataError ? {} : { error: err instanceof Error ? err.name : typeof err }),
    });
    throw new ApiError(
      401,
      "unauthorized",
      expired
        ? "This page was open too long. Close it and open the shop again."
        : "Please open this from Telegram.",
    );
  }
  // The bot-token hash should always fit. When only Telegram's signature does, the token this
  // server holds and the one Telegram uses differ: worth knowing (phone checks use the hash only).
  if (verified.via === "signature") log.warn("sign-in accepted by Telegram's signature only");
  const user = await upsertTelegramUser(verified.user);
  const { token, expiresAt } = issueSession(
    // The start link is not copied in: join links carry secret tokens, and nothing reads it back.
    { uid: user.id, auth: Math.floor(verified.authDate.getTime() / 1000) },
    env.SESSION_SECRET,
  );
  const [memberships, admin] = await Promise.all([membershipsOf(user.id), platformRoleOf(user.id)]);
  const entry = parseStartParam(verified.startParam);
  // From a button in the shop's own channel: counted for the owner (services/channels.ts).
  if ((entry.kind === "shop" || entry.kind === "product") && entry.post)
    await noteVisit(user.id, entry.code, entry.post);
  else if (entry.kind === "auction" && entry.post) await noteAuctionVisit(user.id, entry.id, entry.post);
  // From someone's own link to an item (services/earn.ts).
  if (entry.kind === "product" && entry.sharer)
    await noteShared(user.id, entry.code, entry.productId, entry.sharer);
  return c.json({
    token,
    expiresAt,
    entry,
    me: meView(user, memberships, admin),
  });
});

/**
 * A crash or failed page in the Mini App. Open without a session (a crash can come before
 * sign-in), so it only logs: cleaned text, capped sizes, 20 reports per address per 10 minutes.
 */
v1.post("/client-errors", async (c) => {
  const limited = rateLimit(`client-error:${clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS)}`, {
    limit: 20,
    windowMs: 10 * 60_000,
  });
  if (!limited.ok) return c.body(null, 204);
  const b = await body(
    c,
    z.object({
      kind: z.enum(["crash", "error", "rejection"]),
      message: z.string().max(1000),
      stack: z.string().max(8000).optional(),
      page: z
        .string()
        .max(40)
        .regex(/^[A-Za-z]+$/)
        .optional(),
    }),
  );
  log.warn("app error", {
    kind: b.kind,
    page: b.page,
    message: scrubClientText(b.message, 300),
    stack: scrubClientText(b.stack, 1500),
  });
  return c.body(null, 204);
});

// The picture on a share card. Telegram fetches it with no sign-in, so it only ever shows what
// buyers can already see (share.ts); anything else gets the Yene Store card.
v1.get("/share/img/:kind/:file", async (c) => {
  const kind = c.req.param("kind");
  const id = c.req.param("file").replace(/\.jpg$/, "");
  if (!["y", "s", "p", "t"].includes(kind) || id.length > 40)
    throw new ApiError(404, "not_found", "Photo not found.");
  const address = clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS);
  // No sign-in here, so each address gets a limit before any database lookup.
  if (!rateLimit(`share-look:${address}`, { limit: 300, windowMs: 60_000 }).ok)
    throw new ApiError(429, "rate_limited", "Too many requests. Please wait a moment.");
  const { jpeg, own } = await shareImage(kind, id, address);
  return c.body(new Uint8Array(jpeg), 200, {
    "Content-Type": "image/jpeg",
    // A stand-in picture isn't kept by caches, so the real one shows once it can be had.
    "Cache-Control": own ? "public, max-age=3600" : "no-store",
  });
});

// ── Signing in on a computer (services/computer.ts) ──────────

const computerCode = (c: Context) => {
  const code = c.req.param("code") ?? "";
  if (!/^[0-9a-f]{32}$/.test(code))
    throw new ApiError(404, "not_found", "This code is over. Make a new one on the computer.");
  return code;
};

// Open without a session, like sign-in itself: each address gets a limit.
v1.post("/computer", async (c) => {
  const limited = rateLimit(`computer:${clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS)}`, {
    limit: 30,
    windowMs: 10 * 60_000,
  });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many requests. Please wait a moment.");
  return c.json(await startLogin(c.req.header("user-agent")), 201);
});

v1.post("/computer/check", async (c) => {
  const limited = rateLimit(`computer-check:${clientIp(c.req.raw.headers, env.TRUSTED_PROXY_HOPS)}`, {
    limit: 300,
    windowMs: 60_000,
  });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many requests. Please wait a moment.");
  const { secret } = await body(c, z.object({ secret: z.string().min(20).max(80) }));
  const r = await checkLogin(secret);
  if (r.state !== "ready") return c.json({ state: r.state });
  const user = await getUser(r.userId);
  if (!user) return c.json({ state: "over" });
  return c.json({ state: "ready", token: r.token, me: meView(user, await membershipsOf(user.id), null) });
});

v1.use("*", requireSession);

v1.get("/computer/:code", async (c) => c.json(await loginAsked(computerCode(c))));
v1.post("/computer/:code/approve", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`computer-approve:${user.id}`, { limit: 20, windowMs: 60 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many requests. Please wait a moment.");
  const code = computerCode(c);
  const { number } = await body(c, z.object({ number: z.number().int().min(10).max(99) }));
  return c.json(await approveLogin(user, code, number));
});
v1.get("/computers", async (c) => c.json({ computers: await myComputers(c.get("user").id) }));
// "this": the computer asking, signing itself out.
v1.delete("/computers/this", async (c) => {
  const { pc } = c.get("session");
  if (pc !== undefined) await endComputers(c.get("user").id, pc);
  return c.json({ ok: true });
});
v1.delete("/computers", async (c) => {
  await endComputers(c.get("user").id);
  return c.json({ ok: true });
});
v1.delete("/computers/:id", async (c) => {
  await endComputers(c.get("user").id, positiveInt.parse(c.req.param("id")));
  return c.json({ ok: true });
});

// ── Me ───────────────────────────────────────────────────────

function meView(
  user: {
    id: number;
    firstName: string;
    language: string | null;
    phone: string | null;
    canMessage: boolean;
    savedAddress: string | null;
    personalised: boolean;
  },
  memberships: Awaited<ReturnType<typeof membershipsOf>>,
  platformRole: PlatformRole | null,
) {
  return {
    id: user.id,
    firstName: user.firstName,
    language: user.language,
    phone: user.phone,
    canMessage: user.canMessage,
    // Filled in at checkout when the buyer asked to remember it.
    savedAddress: user.savedAddress,
    // "Personalised for me" (For you) in Settings.
    personalised: user.personalised,
    shops: memberships,
    // Any Yene Store staff opens the admin; each page and action checks the role again.
    isAdmin: platformRole !== null,
    platformRole,
    // For "Share Yene Store" in the menu.
    homeLink: shortHomeLink(shortLinkBase),
  };
}

v1.get("/me", async (c) => {
  const user = c.get("user");
  const [memberships, admin] = await Promise.all([membershipsOf(user.id), platformRoleOf(user.id)]);
  return c.json(meView(user, memberships, admin));
});

// Deleting the account: the app asks twice first. Refused (409) while they own a shop, work for
// Yene Store or have an order in progress.
v1.delete("/me", async (c) => {
  await body(c, z.object({ confirm: z.literal("delete") }));
  await deleteAccount(c.get("user").id);
  return c.json({ deleted: true });
});

v1.delete("/me/address", async (c) => {
  await clearSavedAddress(c.get("user").id);
  return c.json({ savedAddress: null });
});

// For you (foryou.png F4): the person's own choice, and forgetting everything learned.
v1.put("/me/foryou", async (c) => {
  const input = await body(c, z.object({ personalised: z.boolean() }));
  await setPersonalised(c.get("user").id, input.personalised);
  return c.json({ personalised: input.personalised });
});

v1.delete("/me/foryou/history", async (c) => {
  await clearHistory(c.get("user").id);
  return c.json({ cleared: true });
});

// Help: who to write to. Null until a super admin saves a username in Settings.
v1.get("/help", async (c) => c.json({ contact: await supportContact() }));

// ── Following shops ──────────────────────────────────────────
const followLimit = async (userId: number) => {
  const limited = await sharedRateLimit(`follow:${userId}`, { limit: 60, windowMs: 60 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
};
v1.get("/shops/:code/follow", async (c) => c.json(await followState(c.get("user").id, codeParam(c))));
v1.post("/shops/:code/follow", async (c) => {
  const user = c.get("user");
  await followLimit(user.id);
  return c.json(await follow(user.id, codeParam(c)));
});
v1.delete("/shops/:code/follow", async (c) => {
  const user = c.get("user");
  await followLimit(user.id);
  return c.json(await unfollow(user.id, codeParam(c)));
});
v1.patch("/shops/:code/follow", async (c) => {
  const user = c.get("user");
  await followLimit(user.id);
  const patch = await body(
    c,
    z.object({
      newItems: z.boolean().optional(),
      discounts: z.boolean().optional(),
      reopen: z.boolean().optional(),
      posts: z.boolean().optional(),
      mute: z.enum(["week", "off"]).optional(),
    }),
  );
  return c.json(await setFollowPrefs(user.id, codeParam(c), patch));
});
v1.get("/me/following", async (c) => c.json({ shops: await myFollowing(c.get("user").id) }));

v1.post("/shops/:code/reports", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`report:${user.id}`, { limit: 10, windowMs: 60 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many reports in a short time. Please wait.");
  const input = await body(
    c,
    z.object({
      product: z
        .string()
        .regex(/^[A-Za-z0-9]{6}$/)
        .optional(),
      reason: z.enum(REPORT_REASONS),
      note: z.string().max(500).optional(),
    }),
  );
  return c.json(
    await createReport(user.id, codeParam(c), input.product ?? null, input.reason, input.note),
    201,
  );
});

v1.put("/me/language", async (c) => {
  const { language } = await body(c, z.object({ language: z.enum(["am", "en", "om"]) }));
  await setLanguage(c.get("user").id, language);
  return c.json({ language });
});

/**
 * The signed `response` string the Mini App gets from requestContact. Accepted only if Telegram's
 * signature is right and the contact is this same account; otherwise the bot's contact message
 * (handled in the bot) is the way the phone arrives.
 */
v1.post("/me/phone", async (c) => {
  const { response } = await body(c, z.object({ response: z.string().min(1).max(4096) }));
  const user = c.get("user");
  const phone = verifySignedContact(response, env.TELEGRAM_BOT_TOKEN, user.id);
  if (!phone) throw new ApiError(422, "validation_failed", "Couldn't confirm the number. Try again.");
  await setVerifiedPhone(user.id, phone);
  return c.json({ phone });
});

// ── Shop (buyer) ─────────────────────────────────────────────
// Every shop's catalogue is public, so a platform-bot session may open any shop by its code.
// Sessions from a shop's OWN bot (step 6, plan section 3.4) must instead be limited to that one
// shop, taken from the signed start_param; add that check here before own bots are allowed.

v1.get("/shops/:code", async (c) => {
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  const [categories, zones, lastZoneId] = await Promise.all([
    listCategories(shopId),
    activeZones(shopId),
    lastDeliveryZone(shopId, c.get("user").id),
  ]);
  const [otherShops, seals, kind, front, hasCodes] = await Promise.all([
    showsOtherShops(shopId),
    isOn("verified"),
    kindOf(shop.type),
    shopFront(shopId, shop.type),
    hasDiscounts(shopId),
  ]);
  return c.json({
    shop: {
      ...publicShop(shop, seals),
      // A holiday look changes the colour until it ends.
      ...(front?.accent ? { accentColor: front.accent } : {}),
      rating: ratingOf(shop),
      otherShops,
      // What the shop sells decides the product fields and how buyers act (kinds.png).
      kind: publicKind(kind),
      // What the Share button sends.
      link: shortShopLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, shop.code),
    },
    categories,
    zones,
    // The owner's own front page (null: never published one).
    front: front?.parts ?? null,
    hasCodes,
    // Checkout starts with the area of this buyer's last delivery here, when it is still offered.
    myZoneId: zones.some((z) => z.id === lastZoneId) ? lastZoneId : null,
  });
});

v1.get("/shops/:code/products", async (c) => {
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  const q = z
    .object({
      category: positiveInt.optional(),
      q: z.string().max(60).optional(),
      after: positiveInt.optional(),
      limit: z.coerce.number().int().min(1).max(60).optional(),
      sort: z.enum(["new"]).optional(),
    })
    .safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad search.");
  if (q.data.q) await recordSearch(c.get("user"), q.data.q, shopId);
  return c.json(
    await listProducts(shopId, {
      categoryId: q.data.category,
      q: q.data.q,
      after: q.data.after,
      limit: q.data.limit,
      newest: q.data.sort === "new",
      shopType: shop.type,
    }),
  );
});

v1.get("/shops/:code/products/:publicId", async (c) => {
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  const publicId = z
    .string()
    .regex(/^[A-Za-z0-9]{6}$/)
    .safeParse(c.req.param("publicId"));
  if (!publicId.success) throw new ApiError(404, "not_found", "This item is no longer available.");
  const product = await getProduct(shopId, publicId.data, shop.type);
  // For you learns from what was opened (only while the person has it on).
  await recordView(c.get("user"), shopId, publicId.data);
  // Opened from a search: counted for the shop, without saying who (services/find-stats.ts).
  const words = c.req.query("found")?.slice(0, 80);
  if (words)
    void countOpened(
      { shop: { id: shopId, code: shop.code }, publicId: publicId.data, words, userId: c.get("user").id },
      () => itemHas(shopId, publicId.data, words),
    );
  return c.json({
    ...product,
    // "Share and earn": what part of the price someone who shares it gets, or null.
    earnPercent: await earnPercent(shopId, publicId.data, c.get("user")),
    // What the Share button sends.
    link: shortProductLink(shortLinkBase, env.TELEGRAM_BOT_USERNAME, shop.code, publicId.data),
  });
});

v1.post("/shops/:code/cart", async (c) => {
  const { shopId } = await resolveVisibleShop(codeParam(c));
  const { variantIds } = await body(c, z.object({ variantIds: z.array(positiveInt).max(50) }));
  return c.json({ lines: await priceCart(shopId, variantIds) });
});

/** "See all" of a list on the shop's front page. */
v1.get("/shops/:code/front/:part", async (c) => {
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  return c.json(await frontItems(shopId, shop.type, c.req.param("part")));
});

/** What a discount code takes off this cart. Few tries, so codes can't be guessed. */
v1.post("/shops/:code/discount", async (c) => {
  const user = c.get("user");
  const { shopId } = await resolveVisibleShop(codeParam(c));
  const limited = await sharedRateLimit(`discount:${user.id}`, { limit: 30, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many tries. Please wait a few minutes.");
  const input = await body(
    c,
    z.object({ code: z.string().max(40), subtotalSantim: z.number().int().min(1).max(1e12) }),
  );
  const { id: _id, ...d } = await useDiscount(db, shopId, user.id, input.code, input.subtotalSantim);
  return c.json(d);
});

const placeOrderBody = z.object({
  items: z
    .array(
      z.object({
        variantId: positiveInt,
        qty: z.number().int().min(1).max(1000),
        priceSantim: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(50),
  fulfilment: z.enum(["delivery", "pickup"]),
  zoneId: positiveInt.optional(),
  address: z.string().trim().max(300).optional(),
  lat: z.number().min(3).max(15).optional(),
  lng: z.number().min(32).max(48).optional(),
  note: z.string().max(500).optional(),
  deliveryFeeSantim: z.number().int().min(0).max(1e12).optional(),
  discountCode: z.string().max(40).optional(),
  discountSantim: z.number().int().min(0).max(1e12).optional(),
  saveAddress: z.boolean().optional(),
  clientKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,40}$/)
    .optional(),
});

v1.post("/shops/:code/orders", async (c) => {
  const user = c.get("user");
  const input = await body(c, placeOrderBody);
  // A checkout sent again after its answer was lost gets its order back first: not counted
  // against the order limit, and found even if the shop has closed since.
  if (input.clientKey) {
    const { shopId: anyId } = await resolveShop(codeParam(c));
    const made = await orderForKey(user.id, input.clientKey);
    if (made) {
      if (made.shopId !== anyId) throw new ApiError(422, "validation_failed", "Please open your cart again.");
      return c.json(await buyerOrder(anyId, user.id, made.publicId), 201);
    }
  }
  const limited = await sharedRateLimit(`order:${user.id}`, { limit: 10, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many orders in a short time. Please wait.");
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  if (input.fulfilment === "delivery" && input.deliveryFeeSantim === undefined)
    throw new ApiError(422, "validation_failed", "Please open your cart again.");
  const order = await placeOrder(shop, shopId, (await getUser(user.id))!, input);
  return c.json(await buyerOrder(shopId, user.id, order.publicId), 201);
});

v1.get("/shops/:code/orders", async (c) => {
  const { shopId } = await resolveShop(codeParam(c));
  return c.json({ orders: await buyerOrders(shopId, c.get("user").id) });
});

v1.get("/shops/:code/orders/:publicId", async (c) => {
  const { shopId } = await resolveShop(codeParam(c));
  return c.json(await buyerOrder(shopId, c.get("user").id, orderIdParam(c)));
});

v1.post("/shops/:code/orders/:publicId/received", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await resolveShop(codeParam(c));
  const publicId = orderIdParam(c);
  await markReceivedByBuyer(shop, shopId, user.id, publicId);
  return c.json(await buyerOrder(shopId, user.id, publicId));
});

v1.post("/shops/:code/orders/:publicId/cancel", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await resolveShop(codeParam(c));
  const publicId = orderIdParam(c);
  await cancelByBuyer(shop, shopId, user.id, publicId);
  return c.json(await buyerOrder(shopId, user.id, publicId));
});

// ── Manage (owner and staff) ─────────────────────────────────

v1.get("/manage/:code/orders", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c));
  const status = c.req.query("status");
  const filter = status
    ? z
        .array(z.enum(["new", "confirmed", "out_for_delivery", "ready_for_pickup", "delivered", "cancelled"]))
        .safeParse(status.split(","))
    : null;
  if (filter && !filter.success) throw new ApiError(422, "validation_failed", "Bad status filter.");
  const before = z.coerce
    .number()
    .int()
    .positive()
    .max(2_000_000_000)
    .optional()
    .safeParse(c.req.query("before"));
  if (!before.success) throw new ApiError(422, "validation_failed", "Bad page.");
  const [list, summary] = await Promise.all([
    staffOrders(shopId, {
      status: filter?.data as OrderStatus[] | undefined,
      q: c.req.query("q")?.slice(0, 60) || undefined,
      before: before.data,
    }),
    todaySummary(shopId),
  ]);
  // The shop's type picks the picture shown for an item without a photo.
  return c.json({ orders: list.map((o) => ({ ...o, shopType: shop.type })), summary });
});

/** The owner's order page: the order, whether its buyer is blocked here, and the shop type for item pictures. */
async function staffOrderPage(shop: { type: string }, shopId: ShopId, number: number) {
  const [order, buyerBlockId] = await Promise.all([
    staffOrder(shopId, number),
    orderBuyerBlock(shopId, number),
  ]);
  return { ...order, buyerBlockId, shopType: shop.type };
}

v1.get("/manage/:code/orders/:number", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await staffOrderPage(shop, shopId, numberParam(c)));
});

// The shop's own buyer blocks: owners and managers see them, lift one, or block an order's buyer.
v1.get("/manage/:code/blocks", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await listShopBlocks(shopId));
});

v1.post("/manage/:code/orders/:number/block", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  return c.json(await blockOrderBuyer(shopId, user.id, numberParam(c)));
});

v1.delete("/manage/:code/blocks/:blockId", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const blockId = Number(c.req.param("blockId"));
  if (!Number.isSafeInteger(blockId) || blockId < 1 || blockId > 2_147_483_647)
    throw new ApiError(404, "not_found", "This block was already removed.");
  return c.json(await removeShopBlock(shopId, user.id, blockId));
});

const statusBody = z.discriminatedUnion("to", [
  z.object({ to: z.enum(["confirmed", "out_for_delivery", "ready_for_pickup", "delivered"]) }),
  z.object({
    to: z.literal("cancelled"),
    reason: z.enum(["buyer_refused", "no_answer", "out_of_stock", "buyer_asked", "other"]),
    note: z.string().max(300).optional(),
  }),
]);

v1.post("/manage/:code/orders/:number/status", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c));
  const number = numberParam(c);
  const input = await body(c, statusBody);
  const current = await staffOrder(shopId, number);
  await changeStatus(
    shop,
    shopId,
    current.id,
    input.to,
    { kind: "staff", userId: user.id },
    input.to === "cancelled" ? { reason: input.reason, note: input.note } : undefined,
  );
  // The same shape as the page's own GET, so the block line and item pictures stay as they were.
  return c.json(await staffOrderPage(shop, shopId, number));
});

// ── Manage: catalogue (plan step 2) ──────────────────────────
// Everyone on the shop's team may look; only the owner and managers may change things.

const EDITORS = ["owner", "manager"] as const;

const productParam = (c: Context) => {
  const id = c.req.param("publicId") ?? "";
  if (!/^[A-Za-z0-9]{6}$/.test(id)) throw new ApiError(404, "not_found", "Product not found.");
  return id;
};

// Up to 1 billion ETB a unit, so 20 lines × 100 units stay well inside exact JS numbers.
const santim = z.number().int().positive().max(100_000_000_000);
const costSantim = z.number().int().min(0).max(100_000_000_000);
/** Item costs are the owner's (and managers', when allowed): anyone else can't set them unseen. */
function refuseCosts(input: { variants: Array<{ costSantim?: number | null }> }) {
  if (input.variants.some((v) => v.costSantim !== undefined))
    throw new ApiError(403, "forbidden", "Only the owner can change what items cost.");
}
const productBody = z.object({
  name: z.string().max(120),
  categoryId: positiveInt.nullable(),
  description: z.string().max(4000).nullable(),
  facts: z.record(z.string().max(40), z.string().max(200)).refine((f) => Object.keys(f).length <= 20),
  optionNames: z.array(z.string().max(30)).max(2),
  variants: z
    .array(
      z.object({
        id: positiveInt.optional(),
        options: z.array(z.string().max(40)).max(2),
        priceSantim: santim,
        wasPriceSantim: santim.nullable().optional(),
        costSantim: costSantim.nullable().optional(),
        onHand: z.number().int().min(0).max(1_000_000),
        onHandSeen: z.number().int().min(0).max(1_000_000).optional(),
      }),
    )
    .min(1)
    .max(100),
  photos: z.array(z.string().max(200)).max(8),
  status: z.enum(["draft", "active", "hidden"]),
  priceUnit: z.enum(["item", "day", "month"]).optional(),
  version: z.string().max(40).optional(),
});

v1.get("/manage/:code/catalogue", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await catalogueSetup(shop, shopId));
});

v1.get("/manage/:code/products", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c));
  const q = z
    .object({ q: z.string().max(60).optional(), status: z.enum(["active", "hidden", "draft"]).optional() })
    .safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad search.");
  return c.json({ products: await manageProducts(shop, shopId, q.data) });
});

v1.get("/manage/:code/products/:publicId", async (c) => {
  const { shopId, role } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await manageProduct(shopId, productParam(c), await seesProfit(shopId, role)));
});

v1.post("/manage/:code/products", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(c, productBody);
  const profit = await seesProfit(shopId, role);
  if (!profit) refuseCosts(input);
  const { publicId } = await createProduct(shop, shopId, user.id, input);
  return c.json(await manageProduct(shopId, publicId, profit), 201);
});

v1.put("/manage/:code/products/:publicId", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const publicId = productParam(c);
  const input = await body(c, productBody);
  const profit = await seesProfit(shopId, role);
  if (!profit) refuseCosts(input);
  await updateProduct(shop, shopId, user.id, publicId, input);
  return c.json(await manageProduct(shopId, publicId, profit));
});

// "Easy to find": Yene Store's category, the name in Amharic and other words buyers use (search round).
v1.get("/manage/:code/products/:publicId/find", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await easyToFind(shopId, productParam(c)));
});

v1.put("/manage/:code/products/:publicId/find", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      category: z.string().max(24).nullable().optional(),
      nameAm: z.string().max(120).nullable().optional(),
      words: z.array(z.string().max(60)).max(30).optional(),
    }),
  );
  return c.json(await saveEasyToFind(shopId, user.id, productParam(c), input));
});

// What people search for, in numbers (owner and managers; a paid plan, or free when the admin says so).
v1.get("/manage/:code/searches", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await ownerSearches(shopId));
});

// Delete a product: owner and managers (EDITORS), like editing it. Can't be undone.
v1.delete("/manage/:code/products/:publicId", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  await deleteProduct(shopId, user.id, productParam(c));
  return c.json({ ok: true });
});

v1.post("/manage/:code/categories", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const { name } = await body(c, z.object({ name: z.string().max(60) }));
  return c.json(await createCategory(shopId, user.id, name), 201);
});

v1.get("/manage/:code/low-stock", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json({ items: await runningLow(shop, shopId) });
});

// ── Manage: the shop's own money (owner CMS, 1 Jan 2027) ─────
// Everyone on the team sells, writes down credit paid back and closes the day. The owner and
// managers see and change the books; item costs and profit follow seesProfit (services/money.ts).

const channelIds = z.array(z.number().int().min(1).max(2_000_000_000)).max(10);
const moneyId = (c: Context, name: string) => {
  const n = positiveInt.max(2_000_000_000).safeParse(c.req.param(name));
  if (!n.success) throw new ApiError(404, "not_found", "Not found.");
  return n.data;
};
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  // A real day: "2027-02-31" has the right shape only.
  .refine((d) => {
    const at = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(d);
  });
/** The phone's own key for a form, so saving it twice writes it once. */
const formKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,40}$/)
  .optional();
const paidWithBody = z.enum(["cash", "telebirr", "bank"]);
const personBody = z.union([
  z.object({ id: positiveInt }),
  z.object({ name: z.string().max(80), phone: z.string().max(30).nullable().optional() }),
]);
const periodQuery = z.object({
  period: z.enum(["today", "week", "month", "dates"]).default("month"),
  from: z.string().max(10).optional(),
  to: z.string().max(10).optional(),
  only: z.enum(["in", "out"]).optional(),
});
const periodAsked = (c: Context) => {
  const q = periodQuery.safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Pick a start date and an end date.");
  return q.data;
};
/** A generous limit on writing, so a stuck phone or a script can't fill a shop's books. */
async function writeLimit(userId: number) {
  const ok = await sharedRateLimit(`money:${userId}`, { limit: 300, windowMs: 10 * 60_000 });
  if (!ok.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
}

v1.get("/manage/:code/home", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await homePage(shop, shopId, role));
});

v1.get("/manage/:code/money", async (c) => {
  const { shopId, role } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await moneyPage(shopId, role, periodAsked(c)));
});

v1.get("/manage/:code/money/settings", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), OWNER);
  return c.json(await moneySettings(shopId));
});

v1.put("/manage/:code/money/settings", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const input = await body(
    c,
    z
      .object({
        managersSeeProfit: z.boolean(),
        eveningSummary: z.boolean(),
        weeklySummary: z.boolean(),
        lowStockAlerts: z.boolean(),
      })
      .partial()
      .refine((p) => Object.keys(p).length > 0),
  );
  return c.json(await saveMoneySettings(shopId, user.id, input));
});

v1.post("/manage/:code/money/excel", async (c) => {
  const user = c.get("user");
  const { shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  if (!(await seesProfit(shopId, role))) throw new ApiError(403, "forbidden", "Not available.");
  const limited = await sharedRateLimit(`shop-excel:${user.id}`, { limit: 6, windowMs: 10 * 60_000 });
  if (!limited.ok)
    throw new ApiError(429, "rate_limited", "A few files were sent already. Please wait a few minutes.");
  const { range } = periodOf(periodAsked(c).period, c.req.query("from"), c.req.query("to"));
  return c.json(await queueShopReport(shopId, user.id, range), 201);
});

v1.get("/manage/:code/money/days", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  const { range } = periodOf(periodAsked(c).period, c.req.query("from"), c.req.query("to"));
  return c.json({ days: await salesByDay(shopId, range) });
});

/** An Excel file straight to a computer's downloads. */
const excelFile = (c: Context, f: { fileName: string; data: Buffer }) =>
  c.body(new Uint8Array(f.data), 200, {
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="${f.fileName}"`,
  });
const fileLimit = async (userId: number) => {
  const limited = await sharedRateLimit(`shop-excel:${userId}`, { limit: 6, windowMs: 10 * 60_000 });
  if (!limited.ok)
    throw new ApiError(429, "rate_limited", "A few files were sent already. Please wait a few minutes.");
};

v1.get("/manage/:code/money/file", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  await requireOn("excel");
  const { range } = periodOf(periodAsked(c).period, c.req.query("from"), c.req.query("to"));
  await fileLimit(user.id);
  const f = await shopReportFile(shopId, user.id, range.from, range.to);
  if (!f) throw new ApiError(403, "forbidden", "Not available.");
  return excelFile(c, f);
});

v1.get("/manage/:code/entries", async (c) => {
  const { shopId, role } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await entryList(shopId, role, periodAsked(c)));
});

v1.post("/manage/:code/entries", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      kind: z.enum(["expense", "sale", "stock"]),
      category: z.enum(ENTRY_CATEGORIES).nullable(),
      amountSantim: santim,
      day,
      paidWith: paidWithBody,
      note: z.string().max(200).nullable().optional(),
      receiptKey: z.string().max(200).nullable().optional(),
      everyMonth: z.boolean().optional(),
      clientKey: formKey,
    }),
  );
  await writeLimit(user.id);
  return c.json(await addEntry(shopId, user.id, input), 201);
});

v1.post("/manage/:code/entries/upload", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const { contentType } = await body(c, z.object({ contentType: imageType }));
  const limited = await sharedRateLimit(`entry-upload:${user.id}`, { limit: 40, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many photos in a short time. Please wait.");
  return c.json(await createReceiptUpload(shopId, contentType));
});

v1.get("/manage/:code/entries/:id/receipt", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return paperResponse(await readPaper(await entryReceiptKey(shopId, moneyId(c, "id"))));
});

v1.delete("/manage/:code/entries/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  await voidEntry(shopId, user.id, moneyId(c, "id"), c.req.query("stop") === "1");
  return c.json({ ok: true });
});

v1.get("/manage/:code/repeats", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json({ repeats: await repeats(shopId) });
});

v1.delete("/manage/:code/repeats/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  await stopRepeat(shopId, user.id, moneyId(c, "id"));
  return c.json({ ok: true });
});

v1.get("/manage/:code/credit", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await creditBook(shopId));
});

v1.post("/manage/:code/credit", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      person: personBody,
      amountSantim: santim,
      dueDay: day.nullable().optional(),
      note: z.string().max(200).nullable().optional(),
      clientKey: formKey,
    }),
  );
  await writeLimit(user.id);
  return c.json(await giveCredit(shopId, user.id, input), 201);
});

v1.get("/manage/:code/credit/:id", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await creditPerson(shopId, moneyId(c, "id")));
});

v1.post("/manage/:code/credit/:id/paid", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c));
  const input = await body(c, z.object({ amountSantim: santim, paidWith: paidWithBody, clientKey: formKey }));
  await writeLimit(user.id);
  const id = moneyId(c, "id");
  await receivePayment(shopId, user.id, id, input);
  return c.json(await creditPerson(shopId, id));
});

v1.post("/manage/:code/credit/:id/remind", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const id = moneyId(c, "id");
  await remind(shop, shopId, user.id, id);
  return c.json(await creditPerson(shopId, id));
});

v1.delete("/manage/:code/credit/:id/moves/:moveId", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const id = moneyId(c, "id");
  await voidMove(shopId, user.id, id, moneyId(c, "moveId"));
  return c.json(await creditPerson(shopId, id));
});

v1.post("/manage/:code/sales", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c));
  const money = z.number().int().min(0).max(1_000_000_000_000);
  const input = await body(
    c,
    z.object({
      clientKey: z.string().min(8).max(40),
      items: z
        .array(z.object({ variantId: positiveInt, qty: z.number().int().min(1).max(1000) }))
        .min(1)
        .max(50),
      discountSantim: money,
      totalSantim: money,
      cashSantim: money,
      telebirrSantim: money,
      creditSantim: money,
      person: personBody.nullable().optional(),
      dueDay: day.nullable().optional(),
    }),
  );
  await writeLimit(user.id);
  return c.json(await sell(shop, shopId, user.id, input), 201);
});

v1.get("/manage/:code/sales/:id", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await saleDetail(shopId, moneyId(c, "id")));
});

v1.delete("/manage/:code/sales/:id", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c));
  await voidSale(shop, shopId, user.id, role, moneyId(c, "id"));
  return c.json({ ok: true });
});

v1.get("/manage/:code/day", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await dayPage(shopId));
});

v1.post("/manage/:code/day", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c));
  const money = z.number().int().min(0).max(1_000_000_000_000);
  const input = await body(
    c,
    z.object({
      openingSantim: money,
      countedSantim: money,
      // Below zero when more cash was paid out than came in.
      expectedSantim: z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000),
      note: z.string().max(200).nullable().optional(),
    }),
  );
  await writeLimit(user.id);
  return c.json(await closeDay(shopId, user.id, input));
});

v1.get("/manage/:code/stock", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c));
  const page = await stockPage(shop, shopId, role);
  return c.json({
    ...page,
    items: page.items.map(({ photoKey, ...i }) => ({ ...i, photo: mediaUrl(photoKey) })),
  });
});

v1.put("/manage/:code/stock/costs", async (c) => {
  const user = c.get("user");
  const { shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  if (!(await seesProfit(shopId, role)))
    throw new ApiError(403, "forbidden", "Only the owner can change what items cost.");
  const { costs } = await body(
    c,
    z.object({
      costs: z
        .array(z.object({ variantId: positiveInt, costSantim: costSantim.nullable() }))
        .min(1)
        .max(200),
    }),
  );
  await writeLimit(user.id);
  await setCosts(shopId, user.id, costs);
  return c.json({ ok: true });
});

v1.post("/manage/:code/stock/arrived", async (c) => {
  const user = c.get("user");
  const { shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      variantId: positiveInt,
      qty: z.number().int().min(1).max(100_000),
      unitCostSantim: costSantim.nullable().optional(),
      paidWith: paidWithBody.nullable().optional(),
      clientKey: formKey,
    }),
  );
  if (input.unitCostSantim != null && !(await seesProfit(shopId, role)))
    throw new ApiError(403, "forbidden", "Only the owner can change what items cost.");
  await writeLimit(user.id);
  return c.json(await stockArrived(shopId, user.id, input));
});

// ── Products like a spreadsheet (the computer version) ───────

v1.put("/manage/:code/sheet", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const { changes } = await body(
    c,
    z.object({
      changes: z
        .array(
          z
            .object({
              variantId: positiveInt,
              priceSantim: santim.optional(),
              costSantim: costSantim.nullable().optional(),
              wasPriceSantim: santim.optional(),
              onHand: z.number().int().min(0).max(1_000_000).optional(),
              onHandSeen: z.number().int().min(0).max(1_000_000).optional(),
            })
            .refine((x) => (x.onHand === undefined) === (x.onHandSeen === undefined))
            .refine((x) => x.wasPriceSantim === undefined || x.wasPriceSantim > (x.priceSantim ?? Infinity)),
        )
        .min(1)
        .max(MAX_CHANGES),
    }),
  );
  if (changes.some((x) => x.costSantim !== undefined) && !(await seesProfit(shopId, role)))
    throw new ApiError(403, "forbidden", "Only the owner can change what items cost.");
  await requireOn("products");
  await writeLimit(user.id);
  await saveSheet(shop, shopId, user.id, changes);
  return c.json({ ok: true });
});

v1.put("/manage/:code/sheet/shown", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({ publicId: z.string().regex(/^[A-Za-z0-9]{6}$/), shown: z.boolean() }),
  );
  await requireOn("products");
  await writeLimit(user.id);
  await showItem(shopId, user.id, input.publicId, input.shown);
  return c.json({ ok: true });
});

v1.post("/manage/:code/sheet/items", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  const { items } = await body(
    c,
    z.object({
      items: z
        .array(
          z.object({
            name: z.string().trim().min(2).max(120),
            priceSantim: santim,
            costSantim: costSantim.nullable().optional(),
            onHand: z.number().int().min(0).max(1_000_000),
            category: z.string().max(60).nullable().optional(),
          }),
        )
        .min(1)
        .max(MAX_NEW),
    }),
  );
  if (items.some((i) => i.costSantim !== undefined) && !(await seesProfit(shopId, role)))
    throw new ApiError(403, "forbidden", "Only the owner can change what items cost.");
  await requireOn("products");
  await writeLimit(user.id);
  return c.json(await addItems(shop, shopId, user.id, items));
});

v1.get("/manage/:code/sheet/file", async (c) => {
  const user = c.get("user");
  const { shop, shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  await fileLimit(user.id);
  return excelFile(c, await itemsFile(shop, shopId, role));
});

/** The numbers beside the computer's side menu. */
v1.get("/manage/:code/counts", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c));
  const [home, products, credit, people] = await Promise.all([
    homePage(shop, shopId, role),
    productCount(shopId),
    creditTotals(shopId),
    role === "staff" ? 0 : customerCount(shopId),
  ]);
  return c.json({ orders: home.newOrders, products, credit: credit.people, customers: people });
});

// ── Verified badge (decided 26 Dec): the owner's progress and applying ──
v1.get("/manage/:code/verify", async (c) => c.json(await ownerVerify(c.get("user").id, codeParam(c))));
v1.post("/manage/:code/verify", async (c) => c.json(await applyVerify(c.get("user").id, codeParam(c))));

v1.get("/manage/:code/followers", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await ownerFollowers(shop, shopId));
});
v1.post("/manage/:code/posts", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      text: z.string().max(2000),
      photo: z.string().max(120).nullable().optional(),
      followers: z.boolean().optional(),
      channels: channelIds.optional(),
    }),
  );
  return c.json(await postToFollowers(shop, shopId, user.id, input), 201);
});

// ── Manage: the shop's own channels and groups ───────────────
// Connecting, settings and disconnecting are the owner's; managers can look and post.

v1.get("/manage/:code/channels", async (c) => {
  const { shop, shopId, role } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await listChannels(shop, shopId, role));
});

v1.post("/manage/:code/channels/connect", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const input = await body(
    c,
    z.object({ kind: z.enum(["channel", "group"]), invite: z.boolean().optional() }),
  );
  await writeLimit(user.id);
  return c.json(await startConnect(shopId, user.id, input.kind, input.invite), 201);
});

v1.get("/manage/:code/channels/connect/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  return c.json(await connectState(shopId, user.id, moneyId(c, "id")));
});

v1.get("/manage/:code/channels/posts", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  const id = z.coerce.number().int().min(1).max(2_000_000_000);
  const channel = id.safeParse(c.req.query("channel"));
  const before = id.safeParse(c.req.query("before"));
  return c.json(
    await listPosts(
      shopId,
      channel.success ? channel.data : null,
      before.success ? before.data : null,
      c.req.query("sort") === "best",
    ),
  );
});

v1.post("/manage/:code/channels/posts/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const { post } = await body(c, z.object({ post: z.boolean() }));
  return c.json({ result: await decidePost(shopId, moneyId(c, "id"), post) });
});

v1.post("/manage/:code/products/:id/channel-post", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const { channels } = await body(c, z.object({ channels: channelIds.min(1) }));
  await writeLimit(user.id);
  await postItem(shop, shopId, user.id, c.req.param("id"), channels);
  return c.json({ ok: true }, 201);
});

v1.patch("/manage/:code/channels/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const patch = await body(
    c,
    z
      .object({
        language: z.enum(["en", "am"]),
        newItems: z.boolean(),
        discounts: z.boolean(),
        reopen: z.boolean(),
        soldOut: z.boolean(),
        askFirst: z.boolean(),
        readPosts: z.boolean(),
        readAskFirst: z.boolean(),
        readPieces: z.number().int().min(1).max(10_000),
        welcome: z.boolean(),
        maxPerDay: z.number().int().min(1).max(10),
        fromHour: z.number().int().min(0).max(23),
        toHour: z.number().int().min(1).max(24),
      })
      .partial(),
  );
  await writeLimit(user.id);
  await changeChannel(shopId, user.id, moneyId(c, "id"), patch);
  return c.json({ ok: true });
});

v1.delete("/manage/:code/channels/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  await disconnect(shopId, user.id, moneyId(c, "id"));
  return c.json({ ok: true });
});

v1.post("/manage/:code/channels/:id/follow-post", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      text: z.string().max(2000),
      photo: z.string().max(120).nullable(),
      giftPercent: z.number().int().min(1).max(90).nullable(),
    }),
  );
  await writeLimit(user.id);
  await postFollow(shop, shopId, user.id, moneyId(c, "id"), input);
  return c.json({ ok: true }, 201);
});

/** A one-time upload address for one photo (5 minutes, fixed type and size). */
v1.post("/manage/:code/uploads", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const limited = await sharedRateLimit(`upload:${user.id}`, { limit: 60, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many photos in a short time. Please wait.");
  const { kind, contentType } = await body(
    c,
    z.object({
      kind: z.enum(["product", "logo", "post", "page"]),
      contentType: z.enum(Object.keys(IMAGE_TYPES) as [ImageType, ...ImageType[]]),
    }),
  );
  return c.json(await createUpload(shopId, kind, contentType));
});

// ── Manage: shop page, customers, discount codes (owner-cms) ─

const partId = z.string().regex(/^[a-z0-9-]{2,20}$/);
const opens = z
  .discriminatedUnion("to", [
    z.object({ to: z.literal("part"), id: partId }),
    z.object({ to: z.literal("product"), id: z.string().regex(/^[A-Za-z0-9]{6}$/) }),
    z.object({ to: z.literal("category"), id: positiveInt }),
  ])
  .nullable();
const when = z.iso.datetime({ offset: true });
const bannerWords = {
  photo: z.string().max(200).nullable(),
  title: z.string().max(60),
  sub: z.string().max(90),
  opens,
};
const partBase = { id: partId, on: z.boolean() };
const lookBody = z.object({ ...bannerWords, from: when, until: when }).optional();
const pageBody = z.object({
  version: z.number().int().min(0),
  parts: z
    .array(
      z.discriminatedUnion("kind", [
        z.object({ ...partBase, kind: z.literal("line"), text: z.string().max(80) }),
        z.object({
          ...partBase,
          kind: z.literal("banner"),
          ...bannerWords,
          from: when.nullable(),
          until: when.nullable(),
        }),
        z.object({
          ...partBase,
          kind: z.literal("collection"),
          title: z.string().max(40),
          items: z.array(z.string().regex(/^[A-Za-z0-9]{6}$/)).max(24),
        }),
        z.object({ ...partBase, kind: z.literal("new") }),
        z.object({ ...partBase, kind: z.literal("best") }),
        z.object({
          ...partBase,
          kind: z.literal("faq"),
          items: z.array(z.object({ q: z.string().max(120), a: z.string().max(600) })).max(10),
        }),
        z.object({
          ...partBase,
          kind: z.literal("about"),
          text: z.string().max(1000),
          photo: z.string().max(200).nullable(),
        }),
      ]),
    )
    .max(15),
  looks: z.object({ genna: lookBody, timket: lookBody, fasika: lookBody }),
});
const versionBody = z.object({ version: z.number().int().min(0) });

v1.get("/manage/:code/page", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await pageEditor(shopId, shop.type));
});

v1.put("/manage/:code/page", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const { version, ...doc } = await body(c, pageBody);
  await writeLimit(user.id);
  return c.json(await savePage(shopId, shop.type, user.id, version, doc));
});

v1.post("/manage/:code/page/phone", async (c) => {
  const user = c.get("user");
  const { shop } = await requireMember(user.id, codeParam(c), EDITORS);
  await pageToPhone(user, shop);
  return c.json({ sent: true });
});

v1.post("/manage/:code/page/publish", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  return c.json(await publishPage(shopId, shop.type, user.id, (await body(c, versionBody)).version));
});

v1.post("/manage/:code/page/reset", async (c) => {
  const user = c.get("user");
  const { shop, shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  return c.json(await resetPage(shopId, shop.type, user.id, (await body(c, versionBody)).version));
});

v1.get("/manage/:code/page/items/:part", async (c) => {
  const { shop, shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await frontItems(shopId, shop.type, c.req.param("part"), true));
});

v1.get("/manage/:code/customers", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  const q = z
    .object({
      filter: z.enum(CUSTOMER_FILTERS).default("all"),
      q: z.string().max(60).optional(),
      page: z.coerce.number().int().min(1).max(1000).default(1),
    })
    .safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad search.");
  return c.json(await customerList(shopId, q.data));
});

v1.get("/manage/:code/customers/:ref", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  const ref = c.req.param("ref");
  if (!/^[oc][0-9]{1,9}$/.test(ref)) throw new ApiError(404, "not_found", "Not found.");
  return c.json(await customer(shopId, ref));
});

v1.get("/manage/:code/discounts", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await listDiscounts(shopId));
});

v1.post("/manage/:code/discounts", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      code: z.string().max(40),
      percent: z.number().int().nullable(),
      amountSantim: santim.nullable(),
      minSantim: z.number().int().min(0).max(1e12),
      endsAt: when.nullable(),
      maxUses: z.number().int().min(1).max(1_000_000).nullable(),
      oncePerBuyer: z.boolean(),
      followersOnly: z.boolean().optional(),
    }),
  );
  await writeLimit(user.id);
  return c.json(
    await addDiscount(shopId, user.id, { ...input, endsAt: input.endsAt ? new Date(input.endsAt) : null }),
    201,
  );
});

v1.patch("/manage/:code/discounts/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const change = await body(c, z.object({ active: z.boolean() }));
  return c.json(await changeDiscount(shopId, user.id, moneyId(c, "id"), change));
});

v1.delete("/manage/:code/discounts/:id", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  return c.json(await changeDiscount(shopId, user.id, moneyId(c, "id"), "remove"));
});

// ── Manage: look (plan step 2b) ──────────────────────────────

v1.get("/manage/:code/look", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await getLook(shopId));
});

v1.put("/manage/:code/look", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      version: z.string().max(40),
      name: z.string().max(120),
      type: kindKey,
      accentColor: z.string().max(7),
      logo: z.string().max(200).nullable(),
      welcomeText: z.string().max(600).nullable(),
    }),
  );
  return c.json(await updateLook(shopId, user.id, input));
});

// ── Manage: delivery and pickup (plan step 2c) ──────────────

v1.get("/manage/:code/delivery", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await getDelivery(shopId));
});

v1.put("/manage/:code/delivery", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({
      version: z.string().max(64),
      deliveryEnabled: z.boolean(),
      pickupEnabled: z.boolean(),
      pickupAddress: z.string().max(400).nullable(),
      pickupHours: z.string().max(240).nullable(),
      freeDeliveryAboveSantim: z.number().int().nullable(),
      deliveryTimeText: z.string().max(240).nullable(),
      zones: z
        .array(
          z.object({
            id: positiveInt.optional(),
            name: z.string().max(120),
            feeSantim: z.number().int(),
            active: z.boolean(),
          }),
        )
        .max(60),
    }),
  );
  return c.json(await updateDelivery(shopId, user.id, input));
});

// ── Manage: team (plan step 2d) ──────────────────────────────
// Only the owner sees and changes the team. Managers and staff get "Not available."

const OWNER = ["owner"] as const;
const userParam = (c: Context) => {
  const n = z.coerce.number().int().positive().safeParse(c.req.param("userId"));
  if (!n.success) throw new ApiError(404, "not_found", "That person isn't on the team.");
  return n.data;
};
const inviteParam = (c: Context) => {
  const n = positiveInt.safeParse(c.req.param("inviteId"));
  if (!n.success) throw new ApiError(404, "not_found", "That invite is no longer waiting.");
  return n.data;
};
const teamRole = z.object({ role: z.enum(["manager", "staff"]) });

v1.get("/manage/:code/team", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), OWNER);
  return c.json(await getTeam(shopId));
});

v1.post("/manage/:code/team/invites", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const { role } = await body(c, teamRole);
  return c.json(await createInvite(shopId, user.id, role), 201);
});

v1.delete("/manage/:code/team/invites/:inviteId", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  await cancelInvite(shopId, user.id, inviteParam(c));
  return c.json(await getTeam(shopId));
});

v1.put("/manage/:code/team/members/:userId", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const { role } = await body(c, teamRole);
  await changeRole(shopId, user.id, userParam(c), role);
  return c.json(await getTeam(shopId));
});

v1.delete("/manage/:code/team/members/:userId", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  await removeMember(shopId, user.id, userParam(c));
  return c.json(await getTeam(shopId));
});

// ── Manage: setting up and opening the shop (plan step 3c) ───
// The team may look; the owner and managers fill in contact and policies; only the owner
// changes the link and opens the shop.

v1.get("/manage/:code/setup", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await getSetup(shopId));
});

v1.get("/manage/:code/setup/code-check", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const limited = await sharedRateLimit(`code-check:${user.id}`, { limit: 120, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many checks. Please wait a moment.");
  return c.json(await checkCode(shopId, (c.req.query("c") ?? "").slice(0, 40)));
});

v1.put("/manage/:code/setup/code", async (c) => {
  const user = c.get("user");
  // No time limit here: a shop can hold at most MAX_CODES links in all.
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const { code } = await body(c, z.object({ code: z.string().max(40) }));
  return c.json(await changeCode(shopId, user.id, code));
});

v1.get("/manage/:code/contact", async (c) => {
  const user = c.get("user");
  const { shopId, role } = await requireMember(user.id, codeParam(c), EDITORS);
  return c.json(await getContact(shopId, role === "owner" && user.phoneVerifiedAt ? user.phone : null));
});

v1.put("/manage/:code/contact", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const input = await body(
    c,
    z.object({ phone: z.string().max(30), hoursText: z.string().max(400).nullable() }),
  );
  return c.json(await updateContact(shopId, user.id, input));
});

v1.get("/manage/:code/policies", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await getPolicies(shopId));
});

v1.put("/manage/:code/policies", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), EDITORS);
  const { policyText } = await body(c, z.object({ policyText: z.string().max(4000).nullable() }));
  return c.json(await updatePolicies(shopId, user.id, policyText));
});

// "Show my shop on Google" (owner only): search engines may list the shop and its items (27 Dec).
v1.get("/manage/:code/search", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), ["owner"]);
  return c.json(await getSearchListing(shopId));
});

v1.put("/manage/:code/search", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), ["owner"]);
  const { listed } = await body(c, z.object({ listed: z.boolean() }));
  const result = await setSearchListing(shopId, user.id, listed);
  // The public pages and sitemaps follow at once on this server, not after their 10 minutes.
  clearSiteCache();
  return c.json(result);
});

v1.get("/manage/:code/pause", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await getPause(shopId));
});

v1.post("/manage/:code/pause", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const { until } = await body(c, z.object({ until: z.string().max(40).nullable() }));
  return c.json(await pauseShop(shopId, user.id, until));
});

v1.post("/manage/:code/resume", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  return c.json(await resumeShop(shopId, user.id));
});

v1.post("/manage/:code/open", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  return c.json(await openShop(shopId, user.id));
});

v1.get("/manage/:code/share", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await getShareKit(shopId));
});

v1.post("/manage/:code/share/send", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c));
  const limited = await sharedRateLimit(`share-send:${user.id}`, { limit: 3, windowMs: 60 * 60_000 });
  if (!limited.ok)
    throw new ApiError(429, "rate_limited", "The share kit was sent a few times already. Try later.");
  return c.json(await resendShareKit(shopId, user.id));
});

// ── Joining a team from a link (t.me/<bot>?startapp=join_<token>) ─

const joinToken = (c: Context) => {
  const token = c.req.param("token") ?? "";
  if (!/^[A-Za-z0-9-]{16}$/.test(token))
    throw new ApiError(404, "not_found", "This invite link isn't valid.");
  return token;
};
const joinLimit = async (userId: number) => {
  const limited = await sharedRateLimit(`join:${userId}`, { limit: 20, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many tries. Please wait.");
};

v1.get("/join/:token", async (c) => {
  const user = c.get("user");
  await joinLimit(user.id);
  return c.json(await previewInvite(user.id, joinToken(c)));
});

v1.post("/join/:token", async (c) => {
  const user = c.get("user");
  await joinLimit(user.id);
  const joined = await acceptInvite(user, joinToken(c));
  const [memberships, admin] = await Promise.all([membershipsOf(user.id), platformRoleOf(user.id)]);
  return c.json({ ...joined, me: meView(user, memberships, admin) });
});

// ── Applying to open a shop (plan section 4.1, step 3a) ──────

v1.get("/apply", async (c) => c.json(await getApplication(c.get("user").id)));

// The shop link a name would get, shown under the name while it is typed.
v1.get("/apply/link", async (c) => {
  const limited = await sharedRateLimit(`code-check:${c.get("user").id}`, {
    limit: 120,
    windowMs: 10 * 60_000,
  });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many checks. Please wait a moment.");
  return c.json(await previewLink(c.req.query("name") ?? ""));
});

v1.put("/apply", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`apply:${user.id}`, { limit: 120, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
  const patch = await body(
    c,
    z
      .object({
        shopName: z.string().max(200).nullable(),
        shopType: kindKey.nullable(),
        city: z.string().max(60).nullable(),
        area: z.string().max(200).nullable(),
        proof: z.enum(["licence", "id"]).nullable(),
        proofKey: z.string().max(200).nullable(),
        tin: z.string().max(20).nullable(),
        lat: z.number().nullable(),
        lng: z.number().nullable(),
        shopPhotoKey: z.string().max(200).nullable(),
        feeMethod: z.enum(["telebirr", "bank"]).nullable(),
        feeReference: z.string().max(60).nullable(),
        feeReceiptKey: z.string().max(200).nullable(),
      })
      .partial(),
  );
  return c.json(await saveApplication(user.id, patch));
});

v1.post("/apply/uploads", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`apply-upload:${user.id}`, { limit: 12, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many photos in a short time. Please wait.");
  const { kind, contentType } = await body(
    c,
    z.object({
      kind: z.enum(["licence", "id", "shop", "receipt"]),
      contentType: z.enum(Object.keys(IMAGE_TYPES) as [ImageType, ...ImageType[]]),
    }),
  );
  return c.json(await createApplicationUpload(user.id, kind, contentType));
});

v1.post("/apply/submit", async (c) => {
  const user = c.get("user");
  const { agree, feeSantim } = await body(
    c,
    z.object({
      agree: z.boolean().optional(),
      feeSantim: z.number().int().min(0).max(100_000_000_00).optional(),
    }),
  );
  return c.json(await submitApplication(user.id, feeSantim, agree));
});

// ── Super admin: shop requests (step 3b, plan section 4.2) ────

const requestIdParam = (c: Context) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647)
    throw new ApiError(404, "not_found", "Request not found.");
  return id;
};
const noteBody = z.object({ note: z.string().trim().min(5, "Write at least a few words.").max(500) });

v1.get("/admin/dashboard", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  const [d, openReports, badgeRequests, stuck, toDecide, dealItems, things, problems, payments] =
    await Promise.all([
      dashboard(),
      openReportCount(),
      pendingVerifyCount(),
      stuckCount(),
      decideCount(),
      dealsToCheck(),
      thingsToCheck(),
      teamProblemCount(),
      paymentsToCheck(),
    ]);
  return c.json({
    ...d,
    openReports,
    badgeRequests,
    stuck,
    toDecide,
    dealItems,
    things,
    problems,
    payments,
  });
});

const shopFilter = z.enum(["all", "setup", "open", "paused", "closed"]);
const adminShopId = (c: Context) => {
  const n = positiveInt.safeParse(Number(c.req.param("shopId")));
  if (!n.success) throw new ApiError(404, "not_found", "Shop not found.");
  return n.data;
};

v1.get("/admin/shops", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  const filter = shopFilter.safeParse(c.req.query("status") ?? "all");
  return c.json(
    await listShops((filter.success ? filter.data : "all") as ShopFilter, c.req.query("q") ?? ""),
  );
});

v1.get("/admin/shops/:shopId", async (c) => {
  const staff = await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await shopDetail(adminShopId(c), staff));
});

v1.post("/admin/shops/:shopId/status", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, ["super_admin"]);
  const input = await body(
    c,
    z.object({ action: z.enum(["pause", "close", "reopen"]), note: z.string().max(600).nullable() }),
  );
  const id = adminShopId(c);
  await setShopStatus(id, user.id, input.action, input.note);
  return c.json(await shopDetail(id, staff));
});

// Delete a shop for good, keeping its orders and payments (owner, 27 Dec). Super admin only.
v1.post("/admin/shops/:shopId/delete", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, ["super_admin"]);
  const input = await body(c, z.object({ confirmName: z.string().max(120), note: z.string().max(600) }));
  const id = adminShopId(c);
  const done = await deleteShop(id, user.id, input.confirmName, input.note);
  clearSiteCache();
  return c.json({ ...done, shop: await shopDetail(id, staff) });
});

// A shop's products, for staff; the super admin may delete one.
v1.get("/admin/shops/:shopId/products", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  const q = z.object({ q: z.string().max(60).optional() }).safeParse(c.req.query());
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad search.");
  const shop = await shopById(trustedShopId(adminShopId(c)));
  return c.json({
    products: shop.deletedAt ? [] : await manageProducts(shop, trustedShopId(shop.id), q.data),
  });
});
v1.post("/admin/shops/:shopId/products/:publicId/delete", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { note } = await body(c, noteBody);
  await platformDeleteProduct(adminShopId(c), productParam(c), user.id, note);
  clearSiteCache();
  return c.json({ ok: true });
});

// ── Super admin: all orders, buyers, blocks (step 3d-2) ────────

const orderFilter = z.enum(["all", "new", "active", "delivered", "cancelled"]);
/** Telegram ids are bigger than a database int, so a person's id is any safe whole number. */
const idParam = (c: Context, name: string, what: string) => {
  const n = Number(c.req.param(name));
  if (!Number.isSafeInteger(n) || n < 1) throw new ApiError(404, "not_found", `${what} not found.`);
  return n;
};
/** Order and block ids are database ints. */
const rowParam = (c: Context, name: string, what: string) => {
  const n = positiveInt.safeParse(Number(c.req.param(name)));
  if (!n.success) throw new ApiError(404, "not_found", `${what} not found.`);
  return n.data;
};

// Bot messages and timed jobs that gave up. Every staff role can look; only a super admin retries.
v1.get("/admin/stuck", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await stuckWork());
});
v1.post("/admin/stuck/messages/:id/retry", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  await retryMessage(user.id, idParam(c, "id", "Message"));
  return c.json({ ok: true });
});
v1.post("/admin/stuck/jobs/:id/retry", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  await retryJob(user.id, idParam(c, "id", "Job"));
  return c.json({ ok: true });
});

v1.get("/admin/orders", async (c) => {
  const staff = await requirePlatform(c.get("user").id, ALL_STAFF);
  const filter = orderFilter.safeParse(c.req.query("status") ?? "all");
  const before = positiveInt.safeParse(Number(c.req.query("before")));
  return c.json(
    await listAllOrders(
      {
        filter: (filter.success ? filter.data : "all") as OrderFilter,
        q: c.req.query("q") ?? "",
        before: before.success ? before.data : undefined,
      },
      staff,
    ),
  );
});

v1.get("/admin/orders/:orderId", async (c) => {
  const staff = await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await adminOrder(rowParam(c, "orderId", "Order"), staff));
});

v1.get("/admin/buyers", async (c) => {
  const staff = await requirePlatform(c.get("user").id, ALL_STAFF);
  const joined = c.req.query("joined");
  return c.json(await listBuyers(c.req.query("q") ?? "", staff, isJoined(joined) ? joined : undefined));
});

v1.get("/admin/buyers/:userId", async (c) => {
  const staff = await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await buyerDetail(idParam(c, "userId", "Buyer"), staff));
});

v1.post("/admin/buyers/:userId/block", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, ["super_admin"]);
  const id = idParam(c, "userId", "Buyer");
  const { note } = await body(c, z.object({ note: z.string().max(600) }));
  await blockBuyer(id, user.id, note);
  return c.json(await buyerDetail(id, staff));
});

v1.post("/admin/buyers/:userId/unblock", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, ["super_admin"]);
  const id = idParam(c, "userId", "Buyer");
  await unblockBuyer(id, user.id);
  return c.json(await buyerDetail(id, staff));
});

v1.get("/admin/blocks", async (c) => {
  const staff = await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await listBlocks(staff));
});

v1.post("/admin/blocks", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, ["super_admin"]);
  const input = await body(c, z.object({ phone: z.string().max(30), note: z.string().max(600) }));
  await blockPhone(input.phone, user.id, input.note);
  return c.json(await listBlocks(staff));
});

v1.delete("/admin/blocks/:blockId", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, ["super_admin"]);
  await removeBlock(rowParam(c, "blockId", "Block"), user.id);
  return c.json(await listBlocks(staff));
});

// ── Super admin: reports and Excel (step 3d-3) ─────────────────────

v1.get("/admin/reports", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ALL_STAFF);
  const limited = await sharedRateLimit(`report:${user.id}`, { limit: 60, windowMs: 10 * 60_000 });
  if (!limited.ok)
    throw new ApiError(429, "rate_limited", "Too many reports in a short time. Please wait a few minutes.");
  return c.json(await report(parseRange(c.req.query("from"), c.req.query("to"))));
});

v1.post("/admin/reports/excel", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ALL_STAFF);
  await requireOn("excel");
  const input = await body(c, z.object({ from: z.string().max(10), to: z.string().max(10) }));
  const range = parseRange(input.from, input.to);
  const limited = await sharedRateLimit(`report-file:${user.id}`, { limit: 6, windowMs: 10 * 60_000 });
  if (!limited.ok)
    throw new ApiError(429, "rate_limited", "A few files were sent already. Please wait a few minutes.");
  return c.json(await queueReportFile(user.id, range));
});

// ── Super admin: staff and the record (step 3d-4) ──────────────

const platformRole = z.enum(PLATFORM_ROLES);

v1.get("/admin/staff", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  return c.json(await listStaff(user.id));
});

v1.post("/admin/staff/invites", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { role } = await body(c, z.object({ role: platformRole }));
  return c.json(await createStaffInvite(user.id, role));
});

v1.delete("/admin/staff/invites/:inviteId", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  await cancelStaffInvite(user.id, rowParam(c, "inviteId", "Invite"));
  return c.json(await listStaff(user.id));
});

v1.post("/admin/staff/:userId/role", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { role } = await body(c, z.object({ role: platformRole }));
  await setStaffRole(user.id, idParam(c, "userId", "Staff member"), role);
  return c.json(await listStaff(user.id));
});

v1.delete("/admin/staff/:userId", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  await removeStaff(user.id, idParam(c, "userId", "Staff member"));
  return c.json(await listStaff(user.id));
});

v1.get("/admin/record", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin"]);
  const filter = z.enum(["all", "staff", "shops"]).catch("all").parse(c.req.query("filter"));
  const before = z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .safeParse(c.req.query("before"));
  return c.json(
    await listRecord({ filter: filter as RecordFilter, before: before.success ? before.data : undefined }),
  );
});

// ── Feature switches (step 3d-4b) ──────────────────────────────

// Anyone signed in may ask which features are off, so the app can say so before they try.
v1.get("/switches", async (c) => c.json({ off: [...(await offSwitches())] }));
/** The badge's numbers, for the "Verified by Yene Store" sheet buyers open from the seal. */
v1.get("/verify-rules", async (c) => c.json(await getVerifyRules()));

v1.get("/admin/switches", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin"]);
  return c.json(await listSwitches());
});

v1.put("/admin/switches/:key", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const key = z.enum(SWITCHES).safeParse(c.req.param("key"));
  if (!key.success) throw new ApiError(404, "not_found", "There is no such switch.");
  const { on, note } = await body(
    c,
    z.object({ on: z.boolean(), note: z.string().max(300).nullable().optional() }),
  );
  return c.json(await setSwitch(user.id, key.data, on, note ?? null));
});

// ── Searches, and words that mean the same (search round) ─────
// All staff see the numbers; only the super admin changes words or writes to shops.

v1.get("/admin/searches", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await staffSearches(c.req.query("show") === "nothing"));
});

v1.post("/admin/searches/same", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { words, as } = await body(c, z.object({ words: z.string().max(60), as: z.string().max(60) }));
  return c.json(await sameAs(user.id, words, as));
});

v1.post("/admin/searches/hidden", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { words, hidden } = await body(c, z.object({ words: z.string().max(60), hidden: z.boolean() }));
  await hideSearch(user.id, words, hidden);
  return c.json({ ok: true });
});

v1.post("/admin/searches/tell", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const input = await body(
    c,
    z.object({ words: z.string().max(60), category: z.string().max(24), send: z.boolean() }),
  );
  return c.json(await tellShops(user.id, input));
});

v1.get("/admin/same", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json({ groups: await sameGroups((c.req.query("q") ?? "").slice(0, 60)) });
});

const sameBody = z.object({ words: z.array(z.string().max(60)).max(60) });
const sameId = (c: Context) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647)
    throw new ApiError(404, "not_found", "This group is gone.");
  return id;
};
v1.post("/admin/same", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  return c.json(await saveSame(user.id, null, (await body(c, sameBody)).words), 201);
});
v1.put("/admin/same/:id", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  return c.json(await saveSame(user.id, sameId(c), (await body(c, sameBody)).words));
});
v1.delete("/admin/same/:id", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  await dropSame(user.id, sameId(c));
  return c.json({ ok: true });
});

// ── Messages to shop owners, and platform settings (step 3d-4c) ──

v1.get("/admin/messages", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin"]);
  return c.json(await listBroadcasts());
});

v1.post("/admin/messages", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { text, audience } = await body(
    c,
    z.object({ text: z.string().max(2000), audience: z.enum(AUDIENCES) }),
  );
  return c.json(await sendBroadcast(user.id, text, audience));
});

v1.get("/admin/settings", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin"]);
  return c.json(await allSettings());
});

// Reviewers need the ready reasons when asking for more or declining.
v1.get("/admin/reasons", async (c) => {
  await requirePlatform(c.get("user").id);
  const s = await allSettings();
  return c.json({ ask: s.ask_reasons, decline: s.decline_reasons });
});

v1.put("/admin/settings/:key", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const key = z.enum(SETTING_KEYS).safeParse(c.req.param("key"));
  if (!key.success) throw new ApiError(404, "not_found", "There is no such setting.");
  const { values } = await body(c, z.object({ values: z.array(z.string().max(400)).max(400) }));
  return c.json(await setSetting(user.id, key.data, values));
});

// Joining Yene Store's staff from a link (t.me/<bot>?startapp=admin_s<token>): anyone signed in may look.
const staffToken = (c: Context) => {
  const token = c.req.param("token") ?? "";
  if (!/^[A-Za-z0-9-]{16}$/.test(token))
    throw new ApiError(404, "not_found", "This invite link isn't valid.");
  return token;
};

v1.get("/staff-join/:token", async (c) => {
  const user = c.get("user");
  await joinLimit(user.id);
  return c.json(await previewStaffInvite(user.id, staffToken(c)));
});

v1.post("/staff-join/:token", async (c) => {
  const user = c.get("user");
  await joinLimit(user.id);
  await acceptStaffInvite(user, staffToken(c));
  const [memberships, admin] = await Promise.all([membershipsOf(user.id), platformRoleOf(user.id)]);
  return c.json({ me: meView(user, memberships, admin) });
});

v1.get("/admin/requests", async (c) => {
  await requirePlatform(c.get("user").id);
  const tab = z.enum(["new", "asked", "approved", "declined"]).catch("new").parse(c.req.query("tab"));
  return c.json(await listRequests(tab));
});

v1.get("/admin/requests/:id", async (c) => {
  await requirePlatform(c.get("user").id);
  return c.json(await getRequest(requestIdParam(c)));
});

/** The licence, ID or shop photo, passed through for staff only. Never cached anywhere. */
v1.get("/admin/requests/:id/papers/:kind", async (c) => {
  await requirePlatform(c.get("user").id);
  const kind = z.enum(["licence", "id", "shop", "receipt"]).safeParse(c.req.param("kind"));
  if (!kind.success) throw new ApiError(404, "not_found", "Photo not found.");
  return paperResponse(await requestPaper(requestIdParam(c), kind.data));
});

v1.post("/admin/requests/:id/approve", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id);
  return c.json(await approveRequest(requestIdParam(c), user.id));
});

v1.post("/admin/requests/:id/ask", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id);
  const { note } = await body(c, noteBody);
  return c.json(await askForMore(requestIdParam(c), user.id, note));
});

v1.post("/admin/requests/:id/decline", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id);
  const { note, refund } = await body(c, noteBody.extend({ refund: z.boolean().optional() }));
  return c.json(await declineRequest(requestIdParam(c), user.id, note, refund === true));
});

// ── Paywall (PAYWALL_PLAN.md) ─────────────────────────────────
// The super admin sets it up and gives shops free time; reviewers and super admins check payments.

const feeSantim = z.number().int().min(0).max(100_000_000_00);
const paymentIdParam = (c: Context) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647)
    throw new ApiError(404, "not_found", "Payment not found.");
  return id;
};
const CHECKERS: PlatformRole[] = ["super_admin", "reviewer"];

v1.get("/admin/billing", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin"]);
  return c.json({ settings: await getBilling(), plans: await listPlans() });
});

v1.put("/admin/billing", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const opt = (max: number) => z.string().max(max).nullable().optional();
  const patch = await body(
    c,
    z.object({
      enabled: z.boolean().optional(),
      openingFeeSantim: feeSantim.optional(),
      freeMonths: z.number().int().min(0).max(24).optional(),
      graceDays: z.number().int().min(0).max(30).optional(),
      freeFollowerReach: z.number().int().min(1).max(10_000_000).nullable().optional(),
      channelsFree: z.boolean().optional(),
      freeTools: z.array(z.enum(PAID_TOOLS)).max(PAID_TOOLS.length).optional(),
      searchWordsFree: z.boolean().optional(),
      payTo: z
        .object({
          telebirrNumber: opt(20),
          telebirrName: opt(80),
          bankName: opt(80),
          bankAccount: opt(40),
          bankAccountName: opt(80),
        })
        .optional(),
    }),
  );
  await setBilling(user.id, patch);
  return c.json({ settings: await getBilling(), plans: await listPlans() });
});

const planBody = z.object({
  name: z.string().max(40),
  monthlySantim: feeSantim,
  yearlySantim: feeSantim,
  maxProducts: z.number().int().min(1).max(100_000).nullable(),
  maxTeam: z.number().int().min(1).max(1000).nullable(),
  followerReach: z.number().int().min(1).max(10_000_000).nullable().optional(),
  hideOtherShops: z.boolean(),
  ownerTools: z.boolean().optional(),
  channelPosts: z.boolean().optional(),
  tools: z.array(z.enum(PAID_TOOLS)).max(PAID_TOOLS.length).optional(),
  searchWords: z.boolean().optional(),
  active: z.boolean(),
  sort: z.number().int().min(0).max(1000),
});

v1.post("/admin/plans", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  await savePlan(user.id, null, await body(c, planBody));
  return c.json({ plans: await listPlans() });
});

v1.put("/admin/plans/:id", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647)
    throw new ApiError(404, "not_found", "Plan not found.");
  await savePlan(user.id, id, await body(c, planBody));
  return c.json({ plans: await listPlans() });
});

v1.get("/admin/payments", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  const tab = z.enum(["waiting", "refund", "done"]).safeParse(c.req.query("tab") ?? "waiting");
  return c.json(await listPayments(tab.success ? tab.data : "waiting"));
});

v1.get("/admin/payments/:id", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  return c.json(await paymentDetail(paymentIdParam(c)));
});

v1.get("/admin/payments/:id/receipt", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  return paperResponse(await readPaper(await paymentReceiptKey(paymentIdParam(c))));
});

v1.post("/admin/payments/:id/confirm", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const id = paymentIdParam(c);
  await confirmPayment(id, user.id);
  await postHosted(id);
  return c.json(await paymentDetail(id));
});

v1.post("/admin/payments/:id/reject", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const id = paymentIdParam(c);
  const { note, refund } = await body(
    c,
    z.object({ note: z.string().max(300), refund: z.boolean().optional() }),
  );
  await rejectPayment(id, user.id, note, refund === true);
  return c.json(await paymentDetail(id));
});

v1.post("/admin/payments/:id/refunded", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const id = paymentIdParam(c);
  await markRefunded(id, user.id);
  return c.json(await paymentDetail(id));
});

v1.post("/admin/payments/:id/not-received", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const id = paymentIdParam(c);
  const { note } = await body(c, z.object({ note: z.string().max(600) }));
  await markNotReceived(id, user.id, note);
  return c.json(await paymentDetail(id));
});

v1.put("/admin/shops/:shopId/billing", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, ["super_admin"]);
  const patch = await body(
    c,
    z.object({
      freeForever: z.boolean().optional(),
      freeUntil: z.string().datetime({ offset: true }).nullable().optional(),
      planId: z.number().int().min(1).max(2_147_483_647).nullable().optional(),
    }),
  );
  const id = adminShopId(c);
  await setShopBilling(id, user.id, patch);
  return c.json(await shopDetail(id, staff));
});

// The owner: the shop's plan, paid time and payments; only the owner pays.
v1.get("/manage/:code/billing", async (c) => {
  const { shopId, role } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await shopBilling(shopId, role));
});

v1.post("/manage/:code/billing/uploads", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const limited = await sharedRateLimit(`receipt-upload:${user.id}`, { limit: 12, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many photos in a short time. Please wait.");
  const s = await getBilling();
  if (!s.enabled || payMethods(s).length === 0)
    throw new ApiError(409, "conflict", "Paying in the app isn't open right now.");
  const { contentType } = await body(
    c,
    z.object({ contentType: z.enum(Object.keys(IMAGE_TYPES) as [ImageType, ...ImageType[]]) }),
  );
  return c.json(await createReceiptUpload(shopId, contentType));
});

v1.post("/manage/:code/billing/payments", async (c) => {
  const user = c.get("user");
  const { shopId, role } = await requireMember(user.id, codeParam(c), OWNER);
  const limited = await sharedRateLimit(`pay:${user.id}`, { limit: 10, windowMs: 60 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many payments in a short time. Please wait.");
  const input = await body(
    c,
    z.object({
      planId: z.number().int().min(1).max(2_147_483_647),
      months: z
        .number()
        .int()
        .refine((m) => (MONTH_CHOICES as readonly number[]).includes(m)),
      method: z.enum(["telebirr", "bank"]),
      reference: z.string().max(60),
      receiptKey: z.string().max(200),
      amountSantim: z.number().int().min(0).max(100_000_000_00),
    }),
  );
  await submitPlanPayment(shopId, user.id, input);
  return c.json(await shopBilling(shopId, role));
});

// ── Ads (ads.png) ────────────────────────────────────────────
const adIdParam = (c: Context) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647)
    throw new ApiError(404, "not_found", "Ad not found.");
  return id;
};
const imageType = z.enum(Object.keys(IMAGE_TYPES) as [ImageType, ...ImageType[]]);

// A buyer tapped an ad on a Yene Store page (for the owner's "Tapped" and "Ordered").
v1.post("/ads/:id/tap", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`adtap:${user.id}`, { limit: 60, windowMs: 10 * 60_000 });
  if (limited.ok) await recordTap(adIdParam(c), user.id);
  return c.json({ ok: true });
});

// The shop: Promote and My ads. The team can look; only the owner pays.
v1.get("/manage/:code/ads", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c), EDITORS);
  return c.json(await shopAds(shopId));
});

v1.post("/manage/:code/ads/uploads", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const limited = await sharedRateLimit(`ad-upload:${user.id}`, { limit: 20, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many photos in a short time. Please wait.");
  const { kind, contentType } = await body(
    c,
    z.object({ kind: z.enum(["picture", "receipt"]), contentType: imageType }),
  );
  return c.json(
    kind === "picture"
      ? await createUpload(shopId, "ad", contentType)
      : await createReceiptUpload(shopId, contentType),
  );
});

v1.post("/manage/:code/ads", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const limited = await sharedRateLimit(`ad:${user.id}`, { limit: 10, windowMs: 60 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many ads in a short time. Please wait.");
  const input = await body(
    c,
    z.object({
      place: z.enum(AD_PLACES),
      productId: z
        .string()
        .regex(/^[A-Za-z0-9]{6}$/)
        .nullable(),
      words: z.array(z.string().max(40)).max(10).optional(),
      pictureKey: z.string().max(200).nullable().optional(),
      minutes: z.number().int(),
      startAt: z.string().max(40).nullable().optional(),
      method: z.enum(["telebirr", "bank"]),
      reference: z.string().max(60),
      receiptKey: z.string().max(200),
      amountSantim: z.number().int().nonnegative(),
    }),
  );
  await createAd(shopId, user.id, input);
  return c.json(await shopAds(shopId));
});

// Yene Store staff: the Ads page.
v1.get("/admin/ads", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  const tab = z.enum(["check", "running", "ended"]).safeParse(c.req.query("tab") ?? "check");
  return c.json(await listAds(tab.success ? tab.data : "check"));
});

v1.get("/admin/ads/:id", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  return c.json(await adDetail(adIdParam(c)));
});

v1.post("/admin/ads/:id/approve", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const id = adIdParam(c);
  await approveAd(id, user.id);
  return c.json(await adDetail(id));
});

v1.post("/admin/ads/:id/reject", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const id = adIdParam(c);
  const { note, refund } = await body(
    c,
    z.object({ note: z.string().max(300), refund: z.boolean().optional() }),
  );
  await rejectAd(id, user.id, note, refund === true);
  return c.json(await adDetail(id));
});

v1.post("/admin/ads/:id/stop", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const id = adIdParam(c);
  const { note } = await body(c, z.object({ note: z.string().max(300) }));
  await stopAd(id, user.id, note);
  return c.json(await adDetail(id));
});

// Prices, places and Yene Store's own banners: super admin only.
v1.put("/admin/ads/settings", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const lengths = z
    .array(z.object({ minutes: z.number().int(), priceSantim: z.number().int(), on: z.boolean() }))
    .max(20)
    .optional();
  const patch = await body(
    c,
    z.object({
      banner: z.object({ slots: z.number().int().optional(), lengths }).optional(),
      search: z.object({ lengths }).optional(),
      listing: z.object({ every: z.number().int().optional(), lengths }).optional(),
      bannerEverySeconds: z.number().int().optional(),
      bannerHoldSeconds: z.number().int().optional(),
      aheadDays: z.number().int().optional(),
    }),
  );
  return c.json(await setAdSettings(user.id, patch));
});

v1.post("/admin/ads/:id/time", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const id = adIdParam(c);
  const { change, note } = await body(
    c,
    z.object({
      change: z.discriminatedUnion("kind", [
        z.object({ kind: z.enum(["add", "remove"]), minutes: z.number().int() }),
        z.object({ kind: z.literal("end"), endAt: z.string().max(40) }),
        z.object({ kind: z.literal("now") }),
      ]),
      note: z.string().max(300),
    }),
  );
  await changeAdTime(id, user.id, change, note);
  return c.json(await adDetail(id));
});

v1.post("/admin/ads/uploads", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const { contentType } = await body(c, z.object({ contentType: imageType }));
  return c.json(await createUpload(0 as ShopId, "ad", contentType));
});

v1.post("/admin/ads", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const input = await body(
    c,
    z.object({
      sponsor: z.string().max(80).nullable(),
      pictureKey: z.string().max(200),
      linkUrl: z.string().max(200).nullable(),
      days: z.number().int(),
      priceSantim: z.number().int(),
    }),
  );
  const id = await createHouseBanner(user.id, input);
  return c.json(await adDetail(id));
});

// ── Shop kinds and "ask the seller" requests (kinds.png) ─────
v1.get("/kinds", async (c) => c.json({ kinds: (await allKinds()).map(publicKind) }));

const kindBody = z.object({
  nameEn: z.string().max(80),
  nameAm: z.string().max(80),
  noteEn: z.string().max(160).default(""),
  noteAm: z.string().max(160).default(""),
  icon: z.string().max(16),
  colour: z.string().max(7),
  mode: z.enum(["order", "ask"]),
  units: z
    .array(z.enum(["item", "day", "month"]))
    .min(1)
    .max(3),
  dates: z.enum(["none", "range", "day"]),
  fields: z
    .array(
      z.object({
        key: fieldKeyRule.optional(),
        label: z.string().max(60),
        labelAm: z.string().max(60),
        choices: z.array(z.string().max(80)).max(20).optional(),
      }),
    )
    .max(24),
  options: z.array(z.string().max(40)).max(4),
  signup: z.boolean(),
});

v1.get("/admin/kinds", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin"]);
  return c.json({ kinds: await adminKinds(), icons: KIND_ICONS });
});
v1.post("/admin/kinds", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  return c.json(await createKind(user.id, await body(c, kindBody)), 201);
});
v1.put("/admin/kinds/:key", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const key = kindKey.safeParse(c.req.param("key"));
  if (!key.success) throw new ApiError(404, "not_found", "That shop kind doesn't exist.");
  return c.json(await updateKind(user.id, key.data, await body(c, kindBody)));
});

const dayParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
v1.post("/shops/:code/products/:id/request", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`request:${user.id}`, { limit: 10, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many requests in a short time. Please wait.");
  const id = z
    .string()
    .regex(/^[A-Za-z0-9]{6}$/)
    .safeParse(c.req.param("id"));
  if (!id.success) throw new ApiError(404, "not_found", "This item isn't on offer any more.");
  const input = await body(
    c,
    z.object({
      message: z.string().max(2000).nullable().default(null),
      from: dayParam.nullable().default(null),
      to: dayParam.nullable().default(null),
      visit: dayParam.nullable().default(null),
    }),
  );
  const { shop, shopId } = await resolveVisibleShop(codeParam(c));
  return c.json(await createRequest(shop, shopId, (await getUser(user.id))!, id.data, input), 201);
});
v1.get("/shops/:code/requests", async (c) => {
  const { shopId } = await resolveVisibleShop(codeParam(c));
  return c.json(await myRequests(shopId, c.get("user").id));
});
v1.get("/manage/:code/requests", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  const status = z
    .enum(["new", "handled"])
    .default("new")
    .safeParse(c.req.query("status") || undefined);
  const before = positiveInt.optional().safeParse(c.req.query("before") || undefined);
  if (!status.success || !before.success) throw new ApiError(422, "validation_failed", "Bad filter.");
  return c.json(await shopRequests(shopId, status.data, before.data));
});
v1.post("/manage/:code/requests/:id/handled", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c));
  const id = positiveInt.safeParse(c.req.param("id"));
  if (!id.success) throw new ApiError(404, "not_found", "Request not found.");
  return c.json(await markRequestHandled(shopId, user.id, id.data));
});

// ── Marketplace and reviews ──────────────────────────────────
const shopType = kindKey.optional();
const afterQuery = (c: Context) => {
  const a = positiveInt.optional().safeParse(c.req.query("after") || undefined);
  if (!a.success) throw new ApiError(422, "validation_failed", "Bad page.");
  return a.data;
};

/** A share card for Yene Store, a shop or an item: the app passes the id to Telegram's share box. */
v1.post("/share", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`share:${user.id}`, { limit: 30, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many shares in a short time. Please wait.");
  const target = await body(
    c,
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("market") }),
      z.object({ kind: z.literal("shop"), code: z.string().max(40) }),
      z.object({
        kind: z.literal("product"),
        code: z.string().max(40),
        productId: z.string().regex(/^[A-Za-z0-9]{6}$/),
      }),
      z.object({ kind: z.literal("group"), id: z.string().regex(/^[A-Za-z0-9]{10}$/) }),
      z.object({ kind: z.literal("auction"), id: z.string().regex(/^[A-Za-z0-9]{10}$/) }),
      z.object({ kind: z.literal("thing"), thingId: z.string().regex(/^[A-Za-z0-9]{6}$/) }),
    ]),
  );
  return c.json(await prepareShare(user.id, target, user.language === "am" ? "am" : "en"));
});

v1.get("/market", async (c) => {
  const type = shopType.safeParse(c.req.query("type") || undefined);
  if (!type.success) throw new ApiError(422, "validation_failed", "Bad type.");
  return c.json(await marketHome(type.data, c.get("user").id, c.get("user").personalised));
});

v1.get("/market/shops", async (c) => {
  const q = z
    .object({ type: shopType, q: z.string().max(60).optional() })
    .safeParse({ type: c.req.query("type") || undefined, q: c.req.query("q") || undefined });
  if (!q.success) throw new ApiError(422, "validation_failed", "Bad search.");
  return c.json(await marketShops(q.data));
});

v1.get("/market/search", async (c) => {
  const q = z
    .object({ type: shopType, q: z.string().min(1).max(60) })
    .safeParse({ type: c.req.query("type") || undefined, q: c.req.query("q") ?? "" });
  if (!q.success) throw new ApiError(422, "validation_failed", "Type something to search.");
  return c.json(await marketSearch(q.data.q, q.data.type, c.get("user")));
});

v1.get("/market/orders", async (c) => c.json(await buyerOrdersEverywhere(c.get("user").id)));

// The search (1 Jan 2027): every open shop's items, or one shop's own (`shop`). What is asked is
// written as in services/find.ts readAddress. The older /market/search and /shops/:code/products?q=
// stay as they are, for the app version that uses them.
const findIn = async (c: Context) => {
  const code = c.req.query("shop");
  if (!code) return null;
  const { shop, shopId } = await resolveVisibleShop(code.slice(0, 40));
  return { row: shop, id: shopId };
};
const asked = (c: Context) => readAddress((name) => c.req.query(name));
v1.get("/find", async (c) =>
  c.json(await find({ ...asked(c), shop: await findIn(c), viewer: c.get("user") })),
);
v1.get("/find/filters", async (c) => c.json(await findFilters({ ...asked(c), shop: await findIn(c) })));
v1.get("/find/suggest", async (c) =>
  c.json(await suggest({ q: (c.req.query("q") ?? "").slice(0, 80), shop: await findIn(c) })),
);
v1.get("/find/start", async (c) => {
  const user = c.get("user");
  return c.json(await searchStart(user, user.language === "am" ? "am" : "en"));
});
v1.get("/find/home", async (c) => c.json(await homeExtras()));

// For you (foryou.png F2, F3): the whole list, and "Not interested" / "Show fewer from this shop".
v1.get("/market/foryou", async (c) => {
  await requireOn("marketplace");
  const user = c.get("user");
  return c.json(await forYou(user.id, 30, undefined, user.personalised));
});

v1.post("/market/foryou/hide", async (c) => {
  const input = await body(
    c,
    z.object({
      kind: z.enum(["item", "shop"]),
      shop: z.string().min(1).max(40),
      item: z
        .string()
        .regex(/^[A-Za-z0-9]{6}$/)
        .optional(),
    }),
  );
  const user = c.get("user");
  return c.json(await hideFromForYou(user.id, input.kind, input.shop, input.item, user.personalised));
});

// Item alerts (alerts.png): a buyer's saved searches. Every route reads only the buyer's own.
const alertBody = z.object({
  label: z.string().min(1).max(60),
  maxPrice: z.number().int().min(1).max(100_000_000).nullable().default(null),
  shopType: kindKey.nullable().default(null),
  area: z.string().max(80).nullable().default(null),
  // From the search of 1 Jan 2027: what was searched, as in its address (services/alerts.ts).
  find: z
    .object({
      q: z.string().max(80),
      f: z.string().max(600).default(""),
      minPrice: z.number().int().min(1).max(100_000_000).nullable().default(null),
      sale: z.boolean().default(false),
    })
    .nullable()
    .optional(),
});
const alertIdParam = (c: Context) => {
  const n = positiveInt.safeParse(c.req.param("id"));
  if (!n.success) throw new ApiError(404, "not_found", "This alert isn't there any more.");
  return n.data;
};
v1.get("/alerts", async (c) => c.json(await listAlerts(c.get("user").id)));
v1.get("/alerts/areas", async (c) => c.json({ areas: await alertAreas() }));
v1.post("/alerts", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`alerts:${user.id}`, { limit: 30, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
  return c.json(await createAlert(user.id, await body(c, alertBody)), 201);
});
v1.get("/alerts/:id", async (c) => c.json(await getAlert(c.get("user").id, alertIdParam(c))));
v1.put("/alerts/:id", async (c) => {
  const user = c.get("user");
  const limited = await sharedRateLimit(`alerts:${user.id}`, { limit: 30, windowMs: 10 * 60_000 });
  if (!limited.ok) throw new ApiError(429, "rate_limited", "Too many changes in a short time. Please wait.");
  return c.json(await updateAlert(user.id, alertIdParam(c), await body(c, alertBody)));
});
v1.post("/alerts/:id/renew", async (c) => c.json(await renewAlert(c.get("user").id, alertIdParam(c))));
v1.delete("/alerts/:id", async (c) => c.json(await deleteAlert(c.get("user").id, alertIdParam(c))));

v1.get("/shops/:code/products/:publicId/similar", async (c) => {
  const { shopId } = await resolveVisibleShop(codeParam(c));
  const publicId = z
    .string()
    .regex(/^[A-Za-z0-9]{6}$/)
    .safeParse(c.req.param("publicId"));
  if (!publicId.success) throw new ApiError(404, "not_found", "This item is no longer available.");
  const from = c.req.query("from") === "market" ? "market" : "shop";
  return c.json(await similarItems(shopId, publicId.data, from));
});

v1.get("/shops/:code/reviews", async (c) => {
  const { shopId } = await resolveVisibleShop(codeParam(c));
  return c.json(await shopReviews(shopId, afterQuery(c)));
});

v1.post("/shops/:code/orders/:publicId/review", async (c) => {
  const user = c.get("user");
  if (!(await sharedRateLimit(`review:${user.id}`, { limit: 10, windowMs: 600_000 })).ok)
    throw new ApiError(429, "rate_limited", "Too many attempts. Please wait a moment.");
  const { shopId } = await resolveShop(codeParam(c));
  const input = await body(
    c,
    z.object({
      rating: z.number().int().min(1).max(5),
      body: z.string().max(1000).nullish(),
      photos: z.array(z.string().max(160)).max(3).optional(),
    }),
  );
  await createReview(shopId, user.id, orderIdParam(c), input);
  return c.json(await buyerOrder(shopId, user.id, orderIdParam(c)), 201);
});

v1.get("/manage/:code/reviews", async (c) => {
  const { shopId } = await requireMember(c.get("user").id, codeParam(c));
  return c.json(await manageReviews(shopId, afterQuery(c)));
});

v1.post("/manage/:code/reviews/:id/reply", async (c) => {
  const user = c.get("user");
  const { shopId } = await requireMember(user.id, codeParam(c), OWNER);
  const id = positiveInt.safeParse(c.req.param("id"));
  if (!id.success) throw new ApiError(404, "not_found", "Review not found.");
  const { reply } = await body(c, z.object({ reply: z.string().max(1000) }));
  await replyToReview(shopId, id.data, user.id, reply);
  return c.json(await manageReviews(shopId));
});

v1.get("/admin/shops/:shopId/reviews", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await adminShopReviews(adminShopId(c), afterQuery(c)));
});

const MODERATORS: Array<"super_admin" | "support"> = ["super_admin", "support"];
for (const action of ["hide", "show"] as const)
  v1.post(`/admin/reviews/:id/${action}`, async (c) => {
    const user = c.get("user");
    await requirePlatform(user.id, MODERATORS);
    const id = positiveInt.safeParse(c.req.param("id"));
    if (!id.success) throw new ApiError(404, "not_found", "Review not found.");
    const { reason } = await body(c, z.object({ reason: z.string().max(300).optional() }));
    await setReviewHidden(id.data, user.id, action === "hide", reason);
    return c.json({ ok: true });
  });

// ── Reports from buyers (staff) ──────────────────────────────────────────
v1.get("/admin/buyer-reports", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  const status = z.enum(["open", "closed"]).safeParse(c.req.query("status") || "open");
  if (!status.success) throw new ApiError(422, "validation_failed", "Bad status.");
  return c.json(await listReports(status.data, afterQuery(c)));
});

v1.get("/admin/buyer-reports/:id", async (c) => {
  await requirePlatform(c.get("user").id, ALL_STAFF);
  return c.json(await getReport(rowParam(c, "id", "Report")));
});

v1.post("/admin/buyer-reports/:id/close", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ALL_STAFF);
  const id = rowParam(c, "id", "Report");
  const { outcome } = await body(c, z.object({ outcome: z.string().max(300).optional() }));
  await closeReport(id, user.id, outcome);
  return c.json(await getReport(id));
});

v1.post("/admin/buyer-reports/:id/hide-item", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, MODERATORS);
  const id = rowParam(c, "id", "Report");
  const { reason } = await body(c, z.object({ reason: z.string().max(300).optional() }));
  await hideReportedProduct(id, user.id, reason);
  return c.json(await getReport(id));
});

// ── Verified badge: staff review, rules, removal ──
const verifyIdParam = (c: Context) => rowParam(c, "id", "Request");
v1.get("/admin/verify", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  const tab = z.enum(["pending", "approved", "declined"]).catch("pending").parse(c.req.query("tab"));
  return c.json(await listVerifyRequests(tab));
});
v1.get("/admin/verify/:id", async (c) => {
  await requirePlatform(c.get("user").id, CHECKERS);
  return c.json(await getVerifyRequest(verifyIdParam(c)));
});
v1.post("/admin/verify/:id/approve", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  return c.json(await approveVerify(verifyIdParam(c), user.id));
});
v1.post("/admin/verify/:id/decline", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, CHECKERS);
  const { note } = await body(c, noteBody);
  return c.json(await declineVerify(verifyIdParam(c), user.id, note));
});
v1.post("/admin/shops/:shopId/badge/remove", async (c) => {
  const user = c.get("user");
  const staff = await requirePlatform(user.id, CHECKERS);
  const { note } = await body(c, noteBody);
  const id = adminShopId(c);
  await removeVerify(id, user.id, note);
  return c.json(await shopDetail(id, staff));
});
v1.get("/admin/verify-rules", async (c) => {
  await requirePlatform(c.get("user").id, ["super_admin"]);
  return c.json(await getVerifyRules());
});
v1.put("/admin/verify-rules", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, ["super_admin"]);
  const n = z.number().int().optional();
  const patch = await body(
    c,
    z
      .object({ days: n, delivered: n, buyers: n, ratingTenths: n, reviews: n, cancelPct: n, disputes: n })
      .strict(),
  );
  return c.json(await setVerifyRules(user.id, patch));
});

v1.post("/admin/products/:id/allow", async (c) => {
  const user = c.get("user");
  await requirePlatform(user.id, MODERATORS);
  await allowProduct(rowParam(c, "id", "Item"), user.id);
  return c.json({ ok: true });
});

// The marketplace round: everything in services/bans.ts and after has its own route file.
v1.route("/", market);
