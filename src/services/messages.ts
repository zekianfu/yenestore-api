import { env } from "../env";
import { cutText } from "../lib/text";
import { formatEtb } from "../lib/money";
import { both, etbAm, type Both } from "../lib/say";
import { manageLink, manageOrderLink, orderLink } from "../lib/start-param";
import type { OutgoingMessage } from "./queue";

/**
 * Bot message texts. Sent as plain text (no parse mode), so anything a shop or buyer typed can
 * never turn into formatting or links (plan section 9).
 *
 * Each text comes in English and Amharic (lib/say.ts); queueMessage picks the recipient's.
 * The Amharic is a draft for a native speaker to read. Afaan Oromoo falls back to English.
 */
export interface OrderInfo {
  id: number;
  publicId: string;
  number: number;
  status: string;
  fulfilment: "delivery" | "pickup";
  totalSantim: number;
  buyerName: string;
  zoneName: string | null;
  address: string | null;
  itemsLine: string;
}
export interface ShopInfo {
  code: string;
  name: string;
  pickupAddress: string | null;
}

const bot = () => env.TELEGRAM_BOT_USERNAME;

/** Telegram refuses a message over 4,096 characters, so a very long item list is cut. */
export function shortItems(itemsLine: string, max = 3000): string {
  if (itemsLine.length <= max) return itemsLine;
  const cut = itemsLine.slice(0, max);
  // Never keep half of an emoji: the database refuses such text, and the order would fail with it.
  return `${cutText(cut, Math.max(cut.lastIndexOf("\n"), max - 200))}\n…`;
}

export function buyerOrderPlaced(chatId: number, shop: ShopInfo, o: OrderInfo): OutgoingMessage {
  const items = shortItems(o.itemsLine);
  const delivery = o.fulfilment === "delivery";
  return {
    chatId,
    dedupeKey: `o${o.id}:buyer:placed`,
    text: both(
      `Order #${o.number} sent to ${shop.name}.\n\n` +
        `${items}\nTotal: ${formatEtb(o.totalSantim)}, cash on ${delivery ? "delivery" : "pickup"}.\n\n` +
        `The shop will confirm it soon. You'll get a message here at every step.`,
      `ትዕዛዝ #${o.number} ወደ ${shop.name} ተልኳል።\n\n` +
        `${items}\nጠቅላላ፦ ${etbAm(o.totalSantim)}፣ ${delivery ? "ሲደርስ" : "ሲወስዱ"} በጥሬ ገንዘብ።\n\n` +
        `ሱቁ በቅርቡ ያረጋግጣል። በእያንዳንዱ ደረጃ እዚህ መልእክት ይደርስዎታል።`,
    ),
    buttons: [[{ text: VIEW_ORDER, url: orderLink(bot(), shop.code, o.publicId) }]],
  };
}

const VIEW_ORDER = both("View order", "ትዕዛዙን ይመልከቱ");
const OPEN_ORDER = both("Open order", "ትዕዛዙን ክፈት");
const CONFIRM = both("Confirm", "አረጋግጥ");

const BUYER_STATUS_TEXT: Record<string, (shop: ShopInfo, o: OrderInfo) => Both> = {
  confirmed: (s, o) =>
    both(
      `${s.name} confirmed order #${o.number}. ` +
        (o.fulfilment === "delivery"
          ? "They'll let you know when it's on the way."
          : "They'll tell you when it's ready."),
      `${s.name} ትዕዛዝ #${o.number}ን አረጋግጧል። ` +
        (o.fulfilment === "delivery" ? "በመንገድ ላይ ሲሆን ያሳውቁዎታል።" : "ሲዘጋጅ ይነግሩዎታል።"),
    ),
  out_for_delivery: (s, o) =>
    both(
      `Order #${o.number} from ${s.name} is on the way. Please have ${formatEtb(o.totalSantim)} in cash ready.`,
      `ከ${s.name} ያዘዙት ትዕዛዝ #${o.number} በመንገድ ላይ ነው። እባክዎ ${etbAm(o.totalSantim)} በጥሬ ገንዘብ ያዘጋጁ።`,
    ),
  ready_for_pickup: (s, o) =>
    both(
      `Order #${o.number} is ready for pickup at ${s.name}` +
        (s.pickupAddress ? `, ${s.pickupAddress}` : "") +
        `. Pay ${formatEtb(o.totalSantim)} in cash when you collect it.`,
      `ትዕዛዝ #${o.number} በ${s.name}` +
        (s.pickupAddress ? `፣ ${s.pickupAddress}` : "") +
        ` ለመውሰድ ዝግጁ ነው። ሲወስዱ ${etbAm(o.totalSantim)} በጥሬ ገንዘብ ይክፈሉ።`,
    ),
  delivered: (s, o) =>
    both(
      `Order #${o.number} from ${s.name} is complete. Thank you!`,
      `ከ${s.name} ያዘዙት ትዕዛዝ #${o.number} ተጠናቋል። እናመሰግናለን!`,
    ),
  cancelled: (s, o) =>
    both(`Order #${o.number} from ${s.name} was cancelled.`, `ከ${s.name} ያዘዙት ትዕዛዝ #${o.number} ተሰርዟል።`),
};

export function buyerStatusChanged(
  chatId: number,
  shop: ShopInfo,
  o: OrderInfo,
  note?: Both,
): OutgoingMessage {
  const text =
    BUYER_STATUS_TEXT[o.status]?.(shop, o) ??
    both(`Order #${o.number}: ${o.status}`, `ትዕዛዝ #${o.number}፦ ${o.status}`);
  return {
    chatId,
    dedupeKey: `o${o.id}:buyer:${o.status}`,
    text: note ? both(`${text.en}\n\n${note.en}`, `${text.am}\n\n${note.am}`) : text,
    buttons: [[{ text: VIEW_ORDER, url: orderLink(bot(), shop.code, o.publicId) }]],
  };
}

export function staffNewOrder(chatId: number, shop: ShopInfo, o: OrderInfo): OutgoingMessage {
  const place = `${o.zoneName ?? ""}${o.address ? `, ${o.address}` : ""}`;
  const items = shortItems(o.itemsLine);
  const delivery = o.fulfilment === "delivery";
  return {
    chatId,
    dedupeKey: `o${o.id}:staff:${chatId}:new`,
    text: both(
      `New order #${o.number} · ${shop.name}\n\n` +
        `${items}\n${delivery ? `Delivery: ${place}` : "Pickup at the shop"}\nBuyer: ${o.buyerName}\n` +
        `Collect: ${formatEtb(o.totalSantim)} cash`,
      `አዲስ ትዕዛዝ #${o.number} · ${shop.name}\n\n` +
        `${items}\n${delivery ? `ማድረሻ፦ ${place}` : "ከሱቁ ይወሰዳል"}\nገዢ፦ ${o.buyerName}\n` +
        `የሚሰበሰብ፦ ${etbAm(o.totalSantim)} በጥሬ ገንዘብ`,
    ),
    buttons: [
      [
        { text: CONFIRM, callback_data: `oc:${o.id}` },
        { text: both("Call buyer", "ለገዢው ይደውሉ"), callback_data: `op:${o.id}` },
      ],
      [{ text: OPEN_ORDER, url: manageOrderLink(bot(), shop.code, o.number) }],
    ],
  };
}

export function staffReminder(chatId: number, shop: ShopInfo, o: OrderInfo, step: string): OutgoingMessage {
  return {
    chatId,
    dedupeKey: `o${o.id}:staff:${chatId}:remind:${step}`,
    text: both(
      `Order #${o.number} is still waiting to be confirmed (${formatEtb(o.totalSantim)}, ${o.buyerName}).`,
      `ትዕዛዝ #${o.number} አሁንም ማረጋገጫ እየጠበቀ ነው (${etbAm(o.totalSantim)}፣ ${o.buyerName})።`,
    ),
    buttons: [
      [
        { text: CONFIRM, callback_data: `oc:${o.id}` },
        { text: OPEN_ORDER, url: manageOrderLink(bot(), shop.code, o.number) },
      ],
    ],
  };
}

export function staffBuyerReceived(chatId: number, shop: ShopInfo, o: OrderInfo): OutgoingMessage {
  return {
    chatId,
    dedupeKey: `o${o.id}:staff:${chatId}:received`,
    text: both(
      `The buyer says they got order #${o.number}. Mark it delivered once the cash is in.`,
      `ገዢው ትዕዛዝ #${o.number} እንደደረሳቸው ገልጸዋል። ገንዘቡ ሲደርስዎ «ደርሷል» ብለው ምልክት ያድርጉ።`,
    ),
  };
}

export function staffBuyerCancelled(chatId: number, shop: ShopInfo, o: OrderInfo): OutgoingMessage {
  return {
    chatId,
    dedupeKey: `o${o.id}:staff:${chatId}:cancelled`,
    text: both(`Order #${o.number} was cancelled by the buyer.`, `ትዕዛዝ #${o.number} በገዢው ተሰርዟል።`),
  };
}

/** To the shop's whole team when the automatic cancel takes an order nobody confirmed. */
export function staffAutoCancelled(
  chatId: number,
  shop: ShopInfo,
  o: OrderInfo,
  hours: number,
  buyerReachable: boolean,
): OutgoingMessage {
  return {
    chatId,
    dedupeKey: `o${o.id}:staff:${chatId}:auto_cancelled`,
    text: both(
      `Order #${o.number} at ${shop.name} was cancelled automatically: ` +
        `it wasn't confirmed within ${hours} hours (${formatEtb(o.totalSantim)}, ${o.buyerName}). ` +
        (buyerReachable
          ? "The bot is letting the buyer know."
          : "The bot can't message this buyer, so they may not know yet. Please call them."),
      `በ${shop.name} ያለው ትዕዛዝ #${o.number} በራሱ ተሰርዟል፦ ` +
        `በ${hours} ሰዓት ውስጥ አልተረጋገጠም (${etbAm(o.totalSantim)}፣ ${o.buyerName})። ` +
        (buyerReachable
          ? "ቦቱ ለገዢው እያሳወቀ ነው።"
          : "ቦቱ ለዚህ ገዢ መልእክት መላክ አይችልም፣ ስለዚህ ገና ላያውቁ ይችላሉ። እባክዎ ይደውሉላቸው።"),
    ),
    buttons: [[{ text: OPEN_ORDER, url: manageOrderLink(bot(), shop.code, o.number) }]],
  };
}

/** An item that confirming an order left at or under the shop's "running low" number. */
export interface LowItem {
  name: string;
  options: string[];
  /** In stock after the confirm. */
  left: number;
  /** How many of those are held for other orders not confirmed yet. */
  held: number;
}

/** To the owner and managers when confirming an order leaves items low or sold out. */
export function staffLowStock(
  chatId: number,
  shop: ShopInfo,
  o: OrderInfo,
  items: LowItem[],
): OutgoingMessage {
  const named = (i: LowItem) => `${i.name}${i.options.length ? ` (${i.options.join(", ")})` : ""}: `;
  const en = items
    .map(
      (i) =>
        named(i) +
        (i.left <= 0
          ? "sold out"
          : `${i.left} in stock` + (i.held > 0 ? ` (${i.held} of them held, not confirmed yet)` : "")),
    )
    .join("\n");
  const am = items
    .map(
      (i) =>
        named(i) +
        (i.left <= 0 ? "አልቋል" : `${i.left} ቀርቷል` + (i.held > 0 ? ` (ከነሱ ${i.held} ተይዘዋል፣ ገና አልተረጋገጡም)` : "")),
    )
    .join("\n");
  const soldOut = items.every((i) => i.left <= 0);
  return {
    chatId,
    dedupeKey: `o${o.id}:staff:${chatId}:low`,
    text: both(
      `${soldOut ? "Sold out" : "Running low"} at ${shop.name}\n\n${shortItems(en)}\n\nCounted after order #${o.number} was confirmed.`,
      `${soldOut ? "አልቋል" : "እያለቀ ነው"}፦ ${shop.name}\n\n${shortItems(am)}\n\nትዕዛዝ #${o.number} ከተረጋገጠ በኋላ የተቆጠረ።`,
    ),
    buttons: [[{ text: both("Open shop", "ሱቁን ክፈት"), url: manageLink(bot(), shop.code) }]],
  };
}
