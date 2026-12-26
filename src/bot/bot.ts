import { eq } from "drizzle-orm";
import { Bot, InlineKeyboard, Keyboard, type Api } from "grammy";
import { db } from "../db";
import { orders } from "../db/schema";
import { trustedShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { errorIn } from "../lib/i18n-errors";
import { log } from "../lib/logger";
import { both, pick, type Lang, type Say } from "../lib/say";
import { normalizeEtPhone } from "../lib/text";
import { keepFromBot, letEndFromBot } from "../services/alerts";
import { muteFromBot } from "../services/follows";
import { languagesOf } from "../services/queue";
import { changeStatus } from "../services/orders";
import { roleIn, shopById } from "../services/shops";
import { setCanMessage, setVerifiedPhone, upsertTelegramUser } from "../services/users";

/**
 * @yenestorebot. The chat is where messages arrive, and it leads into the Mini App: the Open button
 * beside the message box, and a button under each message.
 * Handles:
 *   /start                 opens the Mini App; the person can now get messages
 *   a shared contact       the buyer's checked phone (only their own number counts)
 *   Confirm / Call buyer   buttons in the shop's new-order alert (staff only, checked per press)
 *   blocking the bot       marks the person unreachable
 * Sending is done by the job runner from the outbox, never directly from here.
 */
export const START_TEXT =
  "Welcome to Yene Store.\n\nTap Open Yene Store to start. Messages about your orders will arrive here.";
const START = both(
  START_TEXT,
  "ወደ የኔ ስቶር እንኳን ደህና መጡ።\n\nለመጀመር «የኔ ስቶርን ክፈት»ን ይንኩ። ስለ ትዕዛዞችዎ መልእክቶች እዚህ ይደርስዎታል።",
);
const OPEN_YENE_STORE = both("Open Yene Store", "የኔ ስቶርን ክፈት");
const NOT_AVAILABLE = both("Not available.", "አይገኝም።");
const WENT_WRONG = both("Something went wrong. Try from the app.", "የሆነ ችግር ተፈጥሯል። ከመተግበሪያው ይሞክሩ።");

/**
 * The bot answers each person in their own language (users.language, lib/say.ts): one lookup per
 * update. Someone not signed in yet gets English.
 */
async function langFor(userId: number | undefined): Promise<Lang> {
  if (!userId) return "en";
  return (await languagesOf(db, [userId])).get(userId) ?? "en";
}

/** The English of an answer, for the checks below that read it. */
const enOf = (s: Say) => (typeof s === "string" ? s : s.en);

/**
 * Makes the button beside the message box in the bot's chat open the Mini App, for every private
 * chat. Telegram never opens a Mini App by itself when a chat is opened, so this is the one-tap way
 * in from the chat. Telegram keeps the setting; doing it at each start keeps the address current.
 * A failure is only logged: the bot works without the button.
 */
export async function showOpenButton(api: Api, url = env.MINIAPP_URL): Promise<boolean> {
  try {
    await api.setChatMenuButton({ menu_button: { type: "web_app", text: "Open", web_app: { url } } });
    return true;
  } catch (err) {
    log.warn("could not set the bot's Open button", { err });
    return false;
  }
}

export function createBot(token = env.TELEGRAM_BOT_TOKEN) {
  // Requests give up after 15 s, well inside the runner's 60 s lease (see src/jobs/runner.ts).
  const bot = new Bot(token, { client: { timeoutSeconds: 15 } });

  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) return;
    await upsertTelegramUser(ctx.from);
    await setCanMessage(ctx.from.id, true);
    const lang = await langFor(ctx.from.id);
    await ctx.reply(pick(START, lang), {
      reply_markup: new InlineKeyboard().webApp(pick(OPEN_YENE_STORE, lang), env.MINIAPP_URL),
    });
  });

  // "Allow messages" pressed in the Mini App: Telegram tells the bot with a service message.
  bot.on("message:write_access_allowed", async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) return;
    await upsertTelegramUser(ctx.from);
    await setCanMessage(ctx.from.id, true);
  });

  bot.command("phone", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const lang = await langFor(ctx.from?.id);
    await ctx.reply(
      pick(
        both(
          "Tap the button below to share your phone number with the shops you order from.",
          "ስልክ ቁጥርዎን ከሚያዝዙባቸው ሱቆች ጋር ለማጋራት ከታች ያለውን ቁልፍ ይንኩ።",
        ),
        lang,
      ),
      {
        reply_markup: new Keyboard()
          .requestContact(pick(both("Share my phone number", "ስልክ ቁጥሬን አጋራ"), lang))
          .oneTime()
          .resized(),
      },
    );
  });

  bot.on("message:contact", async (ctx) => {
    if (ctx.chat.type !== "private" || !ctx.from) return;
    const contact = ctx.message.contact;
    const lang = await langFor(ctx.from.id);
    // Telegram fills user_id only for the sender's own number shared through the button.
    if (contact.user_id !== ctx.from.id) {
      await ctx.reply(
        pick(
          both(
            "Please share your own number with the button, not a saved contact.",
            "እባክዎ የተቀመጠ ዕውቂያ ሳይሆን የራስዎን ቁጥር በቁልፉ ያጋሩ።",
          ),
          lang,
        ),
      );
      return;
    }
    const phone = normalizeEtPhone(contact.phone_number);
    if (!phone) {
      await ctx.reply(
        pick(
          both(
            "For now, shops can only deliver to Ethiopian mobile numbers (+251 9… or +251 7…).",
            "ለጊዜው ሱቆች የሚያደርሱት ለኢትዮጵያ የሞባይል ቁጥሮች ብቻ ነው (+251 9… ወይም +251 7…)።",
          ),
          lang,
        ),
        { reply_markup: { remove_keyboard: true } },
      );
      return;
    }
    await upsertTelegramUser(ctx.from);
    await setVerifiedPhone(ctx.from.id, phone);
    await setCanMessage(ctx.from.id, true);
    await ctx.reply(
      pick(
        both(
          "Thank you. Your number is saved, you can go back to the shop.",
          "እናመሰግናለን። ቁጥርዎ ተቀምጧል፤ ወደ ሱቁ መመለስ ይችላሉ።",
        ),
        lang,
      ),
      { reply_markup: { remove_keyboard: true } },
    );
  });

  // Buttons in the staff alert: "oc:<order id>" confirm, "op:<order id>" show the buyer's phone.
  bot.callbackQuery(/^(oc|op):(\d{1,10})$/, async (ctx) => {
    const [, action, idText] = ctx.match!;
    const lang = await langFor(ctx.from.id);
    const [order] = await db
      .select({ id: orders.id, shopId: orders.shopId, number: orders.number, phone: orders.phone })
      .from(orders)
      .where(eq(orders.id, Number(idText)));
    const shopId = order ? trustedShopId(order.shopId) : null;
    const role = shopId ? await roleIn(ctx.from.id, shopId) : null;
    if (!order || !shopId || !role) {
      await ctx.answerCallbackQuery({ text: pick(NOT_AVAILABLE, lang), show_alert: true });
      return;
    }
    if (action === "op") {
      await ctx.answerCallbackQuery();
      await ctx.reply(
        pick(
          order.phone
            ? both(
                `Buyer's phone for order #${order.number}: ${order.phone}`,
                `የትዕዛዝ #${order.number} ገዢ ስልክ ቁጥር፦ ${order.phone}`,
              )
            : both(
                `The buyer of order #${order.number} deleted their account, so there is no phone number.`,
                `የትዕዛዝ #${order.number} ገዢ መለያቸውን ስለሰረዙ ስልክ ቁጥር የለም።`,
              ),
          lang,
        ),
      );
      return;
    }
    try {
      const shop = await shopById(shopId);
      await changeStatus(shop, shopId, order.id, "confirmed", { kind: "staff", userId: ctx.from.id });
      await ctx.answerCallbackQuery({
        text: pick(both(`Order #${order.number} confirmed.`, `ትዕዛዝ #${order.number} ተረጋግጧል።`), lang),
      });
      await ctx.editMessageReplyMarkup({
        reply_markup: new InlineKeyboard()
          .text(pick(both("Confirmed ✓", "ተረጋግጧል ✓"), lang), "noop")
          .text(pick(both("Call buyer", "ለገዢው ይደውሉ"), lang), `op:${order.id}`),
      });
    } catch (err) {
      // A refusal in the person's language (src/lib/i18n-errors.ts), as the app shows it.
      const text = err instanceof ApiError ? errorIn(lang, err.message) : pick(WENT_WRONG, lang);
      if (!(err instanceof ApiError)) log.error("confirm button failed", { err, orderId: order.id });
      await ctx.answerCallbackQuery({ text, show_alert: true });
    }
  });

  // "Keep it" / "Let it end" under the bot's "your alert ends in 3 days" message. Only the
  // alert's own buyer gets an answer; anyone else sees "Not available.".
  bot.callbackQuery(/^(ak|ae):(\d{1,9})$/, async (ctx) => {
    const [, action, idText] = ctx.match!;
    const id = Number(idText);
    const lang = await langFor(ctx.from.id);
    try {
      const text: Say | null =
        action === "ak" ? await keepFromBot(ctx.from.id, id) : await letEndFromBot(ctx.from.id, id);
      if (text === null || enOf(text) === "This alert isn't there any more.") {
        await ctx.answerCallbackQuery({ text: pick(NOT_AVAILABLE, lang), show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: pick(text, lang) });
      if (action === "ak" && enOf(text).startsWith("Kept"))
        await ctx.editMessageReplyMarkup({
          reply_markup: new InlineKeyboard().text(pick(both("Kept ✓", "ይቆያል ✓"), lang), "noop"),
        });
      if (action === "ae")
        await ctx.editMessageReplyMarkup({
          reply_markup: new InlineKeyboard().text(pick(both("It will end ✓", "ያልቃል ✓"), lang), "noop"),
        });
    } catch (err) {
      log.error("alert button failed", { err, alertId: id });
      await ctx.answerCallbackQuery({ text: pick(WENT_WRONG, lang), show_alert: true });
    }
  });

  // "Mute" under a followed shop's message: a week of quiet from that shop.
  bot.callbackQuery(/^fm:(\d{1,9})$/, async (ctx) => {
    const lang = await langFor(ctx.from.id);
    try {
      const text: Say | null = await muteFromBot(ctx.from.id, Number(ctx.match![1]));
      if (text === null) {
        await ctx.answerCallbackQuery({ text: pick(NOT_AVAILABLE, lang), show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: pick(text, lang) });
    } catch (err) {
      log.error("mute button failed", { err });
      await ctx.answerCallbackQuery({ text: pick(WENT_WRONG, lang), show_alert: true });
    }
  });

  bot.callbackQuery("noop", (ctx) => ctx.answerCallbackQuery());

  bot.on("my_chat_member", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const status = ctx.myChatMember.new_chat_member.status;
    await setCanMessage(ctx.from.id, status !== "kicked");
  });

  bot.catch((err) => log.error("bot update failed", { err: err.error, update: err.ctx.update.update_id }));
  return bot;
}
