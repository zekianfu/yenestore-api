/**
 * A photo sent to the bot by someone who doesn't sell: the items that look like it
 * (services/photo-search.ts). The photo is fetched, looked at and forgotten.
 */
import { InlineKeyboard, type Context } from "grammy";
import type { Message } from "grammy/types";
import { env } from "../env";
import { ApiError } from "../lib/errors";
import { log } from "../lib/logger";
import { sharedRateLimit } from "../lib/rate-limit";
import { both, pick, type Lang } from "../lib/say";
import { homeLink } from "../lib/start-param";
import { errorIn } from "../lib/i18n-errors";
import { find, NOTHING_CHOSEN } from "../services/find";
import { countLook, lookOf, photoSearchOn } from "../services/photo-search";
import { shareImageUrl } from "../services/share";
import { listed } from "./find";
import { photoFromTelegram } from "./photo";

const SHOWN = 5;
/** Big enough to look at; Telegram has each photo in several sizes. */
const SIDE = 300;
/** Photos being fetched and looked at now, of everyone together. */
const MOST_AT_ONCE = 2;
let now = 0;

function smallest(m: Message): string | null {
  const sizes = m.photo ?? [];
  const p = sizes.find((s) => Math.min(s.width, s.height) >= SIDE) ?? sizes[sizes.length - 1];
  return p?.file_id ?? (m.document?.mime_type?.startsWith("image/") ? m.document.file_id : null);
}

/**
 * False when the photo search is off. The answer itself comes a moment later: Telegram isn't kept
 * waiting for it, or it would send the same photo again.
 */
export async function answerPhoto(ctx: Context, lang: Lang): Promise<boolean> {
  const m = ctx.msg as Message;
  const file = smallest(m);
  if (!file || !(await photoSearchOn())) return false;
  // One answer for an album, and one when Telegram sends the same photo again.
  const same = m.media_group_id ?? m.message_id;
  const first = await sharedRateLimit(`photo-seen:${ctx.from!.id}:${same}`, {
    limit: 1,
    windowMs: 60 * 60_000,
  });
  if (!first.ok) return true;
  void answer(ctx, file, lang).catch((err: unknown) => log.warn("photo not answered", { err }));
  return true;
}

async function answer(ctx: Context, file: string, lang: Lang) {
  const reply = { reply_parameters: { message_id: ctx.msg!.message_id, allow_sending_without_reply: true } };
  const say = (text: string) => ctx.reply(text, reply);
  if (now >= MOST_AT_ONCE)
    return say(errorIn(lang, "Photo search can't answer right now. Please try again in a minute."));
  now++;
  try {
    await countLook(ctx.from!.id);
    await ctx.replyWithChatAction("typing").catch(() => {});
    const photo = await photoFromTelegram(ctx.api, file).catch(() => null);
    if (!photo) return await say(errorIn(lang, "This photo can't be read. Please try another one."));
    const { v, category } = await lookOf(photo);
    const r = await find({
      q: "",
      v,
      chosen: category ? { ...NOTHING_CHOSEN, tags: { cat: [category] } } : undefined,
      count: false,
      ads: false,
    });
    const items = r.items.slice(0, SHOWN);
    const keyboard = new InlineKeyboard().url(
      pick(both("Open Yene Store", "የኔ ስቶርን ክፈት"), lang),
      homeLink(env.TELEGRAM_BOT_USERNAME),
    );
    const more = { ...reply, reply_markup: keyboard, parse_mode: "HTML" as const };
    const top = items[0];
    if (!top)
      return await ctx.reply(
        pick(
          both(
            "No shop has anything that looks like this today.\n\nWrite what it is, for example: brown leather bag",
            "ዛሬ ይህን የሚመስል ዕቃ ያለው ሱቅ የለም።\n\nምን እንደሆነ ይጻፉ፤ ለምሳሌ፦ ቡናማ የቆዳ ቦርሳ",
          ),
          lang,
        ),
        more,
      );
    const text = [
      `<b>${pick(both("These look like it", "ይህን የሚመስሉ ዕቃዎች"), lang)}</b>`,
      "",
      ...listed(items, lang),
      "",
      pick(both("Not it? Write what it is.", "አይደለም? ምን እንደሆነ ይጻፉ።"), lang),
    ].join("\n");
    try {
      return await ctx.replyWithPhoto(shareImageUrl("p", top.publicId, top.photo ?? top.shop.logoUrl), {
        caption: text,
        ...more,
      });
    } catch (err) {
      log.warn("photo answer sent without its photo", { err });
      return await ctx.reply(text, { ...more, link_preview_options: { is_disabled: true } });
    }
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    return await say(errorIn(lang, err.message));
  } finally {
    now--;
  }
}
