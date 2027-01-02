import { eq } from "drizzle-orm";
import { Bot, InlineKeyboard, Keyboard, type Api, type Context } from "grammy";
import { db } from "../db";
import { orders, users } from "../db/schema";
import { trustedShopId } from "../db/scope";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { errorIn } from "../lib/i18n-errors";
import { log } from "../lib/logger";
import { sharedRateLimit } from "../lib/rate-limit";
import { both, pick, type Lang, type Say } from "../lib/say";
import { wordsOf } from "../lib/start-param";
import { normalizeEtPhone } from "../lib/text";
import { keepFromBot, letEndFromBot } from "../services/alerts";
import {
  botMembership,
  chatMoved,
  decideFromBot,
  groupStart,
  rightsOf,
  welcomeJoiner,
} from "../services/channels";
import { muteFromBot } from "../services/follows";
import { answerFromReply, threadOfMark } from "../services/questions";
import { answerFromBot } from "../services/things";
import { languagesOf } from "../services/queue";
import { changeStatus } from "../services/orders";
import { roleIn, shopById } from "../services/shops";
import { setCanMessage, setVerifiedPhone, upsertTelegramUser } from "../services/users";
import { postHandlers } from "./posts";
import { alertFromBot, askedIn, chatAnswer, inlineAnswer } from "./find";

/**
 * @yenestorebot. The chat is where messages arrive, and it leads into the Mini App: the Open button
 * beside the message box, and a button under each message.
 * Handles:
 *   /start                 opens the Mini App; the person can now get messages
 *   a shared contact       the buyer's checked phone (only their own number counts)
 *   Confirm / Call buyer   buttons in the shop's new-order alert (staff only, checked per press)
 *   a shop's own channel   being added, its rights, join requests, "Post this?" (services/channels.ts)
 *   words written to it    searched, and answered with the first items (bot/find.ts)
 *   @yenestorebot bag      the same in any chat, to pick an item and send it
 *   Still for sale / Sold  buttons before a person's own thing ends (services/things.ts)
 *   a reply to a question  goes to the other side (services/questions.ts)
 *   posts sent to it       made into the shop's items (bot/posts.ts)
 *   blocking the bot       marks the person unreachable
 * Sending is done by the job runner from the outbox, never directly from here.
 */
/** What Telegram sends the bot; scripts/set-webhook.ts tells Telegram. */
export const BOT_UPDATES = [
  "message",
  "callback_query",
  "my_chat_member",
  "chat_join_request",
  "inline_query",
  "channel_post",
  "edited_channel_post",
] as const;

export const START_TEXT =
  "Welcome to Yene Store.\n\nTap Open Yene Store to start. Messages about your orders will arrive here.";
const START = both(
  START_TEXT,
  "ወደ የኔ ስቶር እንኳን ደህና መጡ።\n\nለመጀመር «የኔ ስቶርን ክፈት»ን ይንኩ። ስለ ትዕዛዞችዎ መልእክቶች እዚህ ይደርስዎታል።",
);
const OPEN_YENE_STORE = both("Open Yene Store", "የኔ ስቶርን ክፈት");
const NOT_AVAILABLE = both("Not available.", "አይገኝም።");
const WENT_WRONG = both("Something went wrong. Try from the app.", "የሆነ ችግር ተፈጥሯል። ከመተግበሪያው ይሞክሩ።");

/** Whether someone runs this group. The list of admins works for a plain member bot too. */
async function runs(api: Api, chatId: number, userId: number): Promise<boolean> {
  try {
    return (await api.getChatAdministrators(chatId)).some((m) => m.user.id === userId);
  } catch (err) {
    log.warn("group admins not read", { err });
    return false;
  }
}

/**
 * The bot answers each person in their own language (users.language, lib/say.ts): one lookup per
 * update. Someone not signed in yet gets English.
 */
async function langFor(userId: number | undefined): Promise<Lang> {
  if (!userId) return "en";
  return (await languagesOf(db, [userId])).get(userId) ?? "en";
}

const SLOW_DOWN = both("That was a lot at once. Please wait a moment.", "በአንድ ጊዜ ብዙ ነበር። እባክዎ ትንሽ ይጠብቁ።");

/** Answers words with what the shops have. False when searching is switched off. */
async function answerWords(ctx: Context, words: string, lang: Lang): Promise<boolean> {
  const from = ctx.from!;
  const limited = await sharedRateLimit(`bot-find:${from.id}`, { limit: 20, windowMs: 60_000 });
  if (!limited.ok) {
    await ctx.reply(pick(SLOW_DOWN, lang));
    return true;
  }
  const [viewer] = await db
    .select({ id: users.id, personalised: users.personalised })
    .from(users)
    .where(eq(users.id, from.id));
  const a = await chatAnswer(words, lang, viewer ?? null);
  if (!a) return false;
  const more = {
    parse_mode: "HTML" as const,
    reply_markup: a.keyboard,
    // "Tell me" reads the words from the message this replies to.
    reply_parameters: { message_id: ctx.msg!.message_id, allow_sending_without_reply: true },
  };
  if (a.photo) {
    try {
      await ctx.replyWithPhoto(a.photo, { caption: a.text, ...more });
      return true;
    } catch (err) {
      // Telegram could not fetch the picture: the words alone still help.
      log.warn("search answer sent without its photo", { err });
    }
  }
  await ctx.reply(a.text, { ...more, link_preview_options: { is_disabled: true } });
  return true;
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

  bot.command("start", async (ctx, next) => {
    if (ctx.chat.type !== "private" || !ctx.from) return next();
    await upsertTelegramUser(ctx.from);
    await setCanMessage(ctx.from.id, true);
    const lang = await langFor(ctx.from.id);
    // "See all 48 in Yene Store" over the rows in another chat: the same words, answered here.
    const words = wordsOf(ctx.match);
    if (words && (await answerWords(ctx, words, lang))) return;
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

  // "Still for sale" / "Sold" under "is it still for sale?" (services/things.ts).
  bot.callbackQuery(/^(tk|ts):(\d{1,9})$/, async (ctx) => {
    const lang = await langFor(ctx.from.id);
    try {
      const text = await answerFromBot(ctx.from.id, Number(ctx.match![2]), ctx.match![1] === "ts");
      if (!text) {
        await ctx.answerCallbackQuery({ text: pick(NOT_AVAILABLE, lang), show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: pick(text, lang) });
      await ctx.editMessageReplyMarkup({
        reply_markup: new InlineKeyboard().text(pick(text, lang), "noop"),
      });
    } catch (err) {
      // A plain refusal (no free place, banned) is told as it is.
      const why = err instanceof ApiError ? errorIn(lang, err.message) : pick(WENT_WRONG, lang);
      if (!(err instanceof ApiError)) log.error("thing button failed", { err });
      await ctx.answerCallbackQuery({ text: why.slice(0, 200), show_alert: true });
    }
  });

  // A reply to the bot's message about a question goes to the other side (services/questions.ts).
  // Who may write in that thread is checked there, by the replier's own account.
  bot.on("message:text", async (ctx, next) => {
    const to = ctx.message.reply_to_message;
    const thread = ctx.chat.type === "private" && to?.from?.id === ctx.me.id ? threadOfMark(to.text) : null;
    if (!thread || ctx.message.text.startsWith("/")) return next();
    const lang = await langFor(ctx.from.id);
    try {
      await ctx.reply(pick(await answerFromReply(ctx.from.id, thread, ctx.message.text), lang));
    } catch (err) {
      if (!(err instanceof ApiError)) log.error("question reply failed", { err });
      await ctx.reply(err instanceof ApiError ? errorIn(lang, err.message) : pick(WENT_WRONG, lang));
    }
  });

  bot.callbackQuery("noop", (ctx) => ctx.answerCallbackQuery());

  // ── A shop's own channels and groups (services/channels.ts) ──

  // "/start c<token>" in a group: sent by Telegram when the bot was added with a Connect link.
  bot.command("start", async (ctx) => {
    const token = /^c([A-Za-z0-9]{20})$/.exec(ctx.match)?.[1];
    if (!token || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) return;
    const chatId = ctx.chat.id;
    try {
      await groupStart(
        ctx.chat,
        token,
        {
          id: ctx.senderChat ? null : (ctx.from?.id ?? null),
          isAdmin: async () => ctx.from !== undefined && runs(ctx.api, chatId, ctx.from.id),
        },
        async () => rightsOf("group", await ctx.api.getChatMember(chatId, ctx.me.id)),
      );
    } catch (err) {
      log.error("group connect failed", { err });
    }
  });

  bot.on("message:migrate_to_chat_id", (ctx) => chatMoved(ctx.chat.id, ctx.message.migrate_to_chat_id));

  bot.on("chat_join_request", async (ctx) => {
    const r = ctx.chatJoinRequest;
    await welcomeJoiner(r.chat.id, r.from.id, r.user_chat_id, r.from.language_code);
  });

  // The owner's answer to "Post this in your channel?".
  bot.callbackQuery(/^cp:(\d{1,9}):([yn])$/, async (ctx) => {
    const lang = await langFor(ctx.from.id);
    try {
      const done = await decideFromBot(ctx.from.id, Number(ctx.match![1]), ctx.match![2] === "y");
      const text =
        done === "queued"
          ? both("It will be posted ✓", "ይለጠፋል ✓")
          : done === "skipped"
            ? both("Not posted", "አልተለጠፈም")
            : both("This was already answered, or it is too late.", "ይህ አስቀድሞ ተመልሷል፣ ወይም ጊዜው አልፏል።");
      await ctx.answerCallbackQuery({ text: pick(text, lang) });
      await ctx.editMessageReplyMarkup({
        reply_markup: new InlineKeyboard().text(pick(done ? text : both("Answered", "ተመልሷል"), lang), "noop"),
      });
    } catch (err) {
      const said = err instanceof ApiError ? errorIn(lang, err.message) : pick(WENT_WRONG, lang);
      if (!(err instanceof ApiError)) log.error("channel post button failed", { err });
      await ctx.answerCallbackQuery({ text: said, show_alert: true });
    }
  });

  // ── Searching from Telegram (bot/find.ts) ──

  bot.on("inline_query", async (ctx) => {
    const lang = await langFor(ctx.from.id);
    try {
      const { results, ...rest } = await inlineAnswer(ctx.inlineQuery.query, ctx.inlineQuery.offset, lang);
      // Kept by Telegram for a minute, for this person: the words are in their language.
      await ctx.answerInlineQuery(results, { ...rest, cache_time: 60, is_personal: true });
    } catch (err) {
      // Too late to answer (the person typed on) is normal.
      log.warn("inline search not answered", { err });
    }
  });

  bot.callbackQuery("fa", async (ctx) => {
    const lang = await langFor(ctx.from.id);
    try {
      const asked = askedIn(ctx.callbackQuery.message?.reply_to_message?.text);
      const limited = await sharedRateLimit(`alerts:${ctx.from.id}`, { limit: 30, windowMs: 10 * 60_000 });
      const text = limited.ok ? await alertFromBot(ctx.from.id, asked) : SLOW_DOWN;
      await ctx.answerCallbackQuery({ text: pick(text, lang), show_alert: true });
    } catch (err) {
      const said = err instanceof ApiError ? errorIn(lang, err.message) : pick(WENT_WRONG, lang);
      if (!(err instanceof ApiError)) log.error("alert from the bot failed", { err });
      await ctx.answerCallbackQuery({ text: said, show_alert: true });
    }
  });

  // Before the words: a forwarded post is words too.
  postHandlers(bot, { langFor, start: START, open: OPEN_YENE_STORE });

  // Last of the messages: words nothing above took. Not a command, and not a card someone picked
  // from the rows while in this chat.
  bot.on("message:text", async (ctx) => {
    if (ctx.chat.type !== "private" || ctx.msg.via_bot || ctx.msg.text.startsWith("/")) return;
    await upsertTelegramUser(ctx.from);
    await setCanMessage(ctx.from.id, true);
    const lang = await langFor(ctx.from.id);
    if (await answerWords(ctx, ctx.msg.text, lang)) return;
    await ctx.reply(pick(START, lang), {
      reply_markup: new InlineKeyboard().webApp(pick(OPEN_YENE_STORE, lang), env.MINIAPP_URL),
    });
  });

  bot.on("my_chat_member", async (ctx) => {
    if (ctx.chat.type !== "private") {
      const { chat, from } = ctx;
      const id = await botMembership(chat, from.id, ctx.myChatMember.new_chat_member, () =>
        runs(ctx.api, chat.id, from.id),
      );
      if (id !== null) log.info("channel connected or changed", { channelId: id });
      return;
    }
    const status = ctx.myChatMember.new_chat_member.status;
    await setCanMessage(ctx.from.id, status !== "kicked");
  });

  bot.catch((err) => log.error("bot update failed", { err: err.error, update: err.ctx.update.update_id }));
  return bot;
}
