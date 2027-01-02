/**
 * Posts sent to the bot (services/posts.ts): what an owner or manager forwards, or sends as a photo
 * with words, and the new posts of a connected channel. They are only saved here, without a word;
 * the answer comes once, when all that was sent together is read.
 */
import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { Message } from "grammy/types";
import { env, shortLinkBase } from "../env";
import { log } from "../lib/logger";
import { sharedRateLimit } from "../lib/rate-limit";
import { both, pick, type Lang, type Say } from "../lib/say";
import {
  chooseShop,
  editedPost,
  editsAShop,
  keepPost,
  readingChannel,
  type Arrived,
} from "../services/posts";
import { threadOfMark } from "../services/questions";
import { isOn } from "../services/switches";
import { answerPhoto } from "./photo-find";
import { setCanMessage, upsertTelegramUser } from "../services/users";

const OFF = both(
  "Turning posts into items is paused for now. Please try again later.",
  "ልጥፎችን ወደ ዕቃ መቀየር ለጊዜው ቆሟል። እባክዎ ቆይተው እንደገና ይሞክሩ።",
);

const ONLY_WORDS = both(
  "Only words can be sent as an answer. Please write it as a message, or open the question in Yene Store.",
  "እንደ መልስ መላክ የሚቻለው ጽሑፍ ብቻ ነው። እባክዎ በመልእክት ይጻፉት፣ ወይም ጥያቄውን በየኔ ስቶር ይክፈቱ።",
);

/** The photo in a message, in Telegram's biggest size, or a picture sent as a file. */
export function photoIn(m: Message): { id: string; uid: string } | null {
  const p =
    m.photo?.[m.photo.length - 1] ?? (m.document?.mime_type?.startsWith("image/") ? m.document : null);
  return p ? { id: p.file_id, uid: p.file_unique_id } : null;
}

/** A button only Yene Store's own posts have. */
function hasOurButton(m: Message): boolean {
  const ours = [`https://t.me/${env.TELEGRAM_BOT_USERNAME}`, shortLinkBase, env.MINIAPP_URL]
    .filter((u): u is string => Boolean(u))
    .map((u) => u.toLowerCase());
  return (m.reply_markup?.inline_keyboard ?? []).flat().some((b) => {
    const url = "url" in b ? b.url.toLowerCase() : "";
    return ours.some((o) => url === o || url.startsWith(`${o}?`) || url.startsWith(`${o}/`));
  });
}

export function arrived(m: Message, botId: number): Arrived {
  const o = m.forward_origin;
  const own = m.chat.type === "channel";
  return {
    chatId: m.chat.id,
    messageId: m.message_id,
    albumId: m.media_group_id ?? null,
    originChat: o?.type === "channel" ? o.chat.id : own ? m.chat.id : null,
    originMessage: o?.type === "channel" ? o.message_id : own ? m.message_id : null,
    postedAt: new Date((o?.date ?? m.date) * 1000),
    words: m.text ?? m.caption ?? "",
    struck: (m.entities ?? m.caption_entities ?? [])
      .filter((e) => e.type === "strikethrough")
      .map((e): [number, number] => [e.offset, e.offset + e.length]),
    file: photoIn(m),
    ours: m.via_bot?.id === botId || hasOurButton(m),
  };
}

/** Looks like a post: brought from somewhere, or a photo with words or from an album. */
const isPost = (m: Message) =>
  (m.text !== undefined || photoIn(m) !== null) &&
  (m.forward_origin !== undefined ||
    (photoIn(m) !== null && (m.caption !== undefined || m.media_group_id !== undefined)));

export function postHandlers(
  bot: Bot,
  say: { langFor: (id: number | undefined) => Promise<Lang>; start: Say; open: Say },
) {
  // A photo or a voice message as the answer to a question: it is neither an answer nor a post.
  bot.on("message", async (ctx, next) => {
    const to = ctx.msg.reply_to_message;
    if (ctx.chat.type !== "private" || ctx.msg.text !== undefined || to?.from?.id !== ctx.me.id)
      return next();
    if (!threadOfMark(to.text ?? to.caption)) return next();
    if (await once(ctx, "only-words")) await ctx.reply(pick(ONLY_WORDS, await say.langFor(ctx.from.id)));
  });

  bot.on("message", async (ctx, next) => {
    const m = ctx.msg as Message;
    if (ctx.chat.type !== "private" || !isPost(m) || m.text?.startsWith("/")) return next();
    if (!(await editsAShop(ctx.from.id))) return next();
    await upsertTelegramUser(ctx.from);
    await setCanMessage(ctx.from.id, true);
    if (await isOn("posts_to_items")) return keepPost(arrived(m, ctx.me.id), { userId: ctx.from.id });
    if (await once(ctx, "off")) await ctx.reply(pick(OFF, await say.langFor(ctx.from.id)));
  });

  // A photo from anyone else: what looks like it, when that is switched on (bot/photo-find.ts). If not,
  // the way in, once for an album or a pile of them.
  bot.on(["message:photo", "message:document"], async (ctx, next) => {
    if (ctx.chat.type !== "private" || ctx.msg.via_bot || !photoIn(ctx.msg as Message)) return next();
    await upsertTelegramUser(ctx.from);
    await setCanMessage(ctx.from.id, true);
    const lang = await say.langFor(ctx.from.id);
    if (await answerPhoto(ctx, lang)) return;
    if (!(await once(ctx, "photo"))) return;
    await ctx.reply(pick(say.start, lang), {
      reply_markup: new InlineKeyboard().webApp(pick(say.open, lang), env.MINIAPP_URL),
    });
  });

  bot.on("channel_post", async (ctx) => {
    const m = ctx.msg as Message;
    if (!photoIn(m) && !m.text) return;
    const channel = await readingChannel(ctx.chat.id);
    if (channel && (await isOn("posts_to_items"))) await keepPost(arrived(m, ctx.me.id), channel);
  });

  bot.on("edited_channel_post", async (ctx) => {
    const m = ctx.msg as Message;
    if ((await readingChannel(ctx.chat.id)) && (await isOn("posts_to_items")))
      await editedPost(arrived(m, ctx.me.id));
  });

  // "Which shop are these 18 posts for?"
  bot.callbackQuery(/^ps:(\d{1,10}):(\d{1,10})$/, async (ctx) => {
    const lang = await say.langFor(ctx.from.id);
    const shop = await chooseShop(ctx.from.id, Number(ctx.match[1]), Number(ctx.match[2]));
    if (shop === null) {
      const late = both("This was already answered, or it is too late.", "ይህ አስቀድሞ ተመልሷል፣ ወይም ጊዜው አልፏል።");
      await ctx.answerCallbackQuery({ text: pick(late, lang), show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText(
        pick(both(`For ${shop}. I am reading them now.`, `ለ${shop}። አሁን እያነበብኳቸው ነው።`), lang),
      );
    } catch (err) {
      log.warn("shop question not updated", { err });
    }
  });
}

const once = async (ctx: Context, what: string) =>
  (await sharedRateLimit(`bot-${what}:${ctx.from!.id}`, { limit: 1, windowMs: 60_000 })).ok;
