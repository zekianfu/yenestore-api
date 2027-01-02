import type { Api } from "grammy";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanPhoto, photoFromTelegram } from "./photo";

const jpeg = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#3390ec" } }).jpeg();
const api = (path: string | undefined, size = 1000) =>
  ({ getFile: vi.fn(async () => ({ file_path: path, file_size: size })) }) as unknown as Api;
const TOKEN = process.env.TELEGRAM_BOT_TOKEN!;

afterEach(() => vi.restoreAllMocks());

describe("a photo from Telegram", () => {
  it("is drawn again: smaller, upright, and without where it was taken", async () => {
    const from = await jpeg(3000, 2000)
      .withExif({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "9/1 1/1 0/1" }, IFD0: { Make: "Tecno" } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect((await sharp(from).metadata()).exif).toBeDefined();
    const out = await sharp((await cleanPhoto(from))!).metadata();
    expect(out).toMatchObject({ format: "webp", width: 1067, height: 1600 });
    expect(out.exif).toBeUndefined();
    expect(out.orientation).toBeUndefined();
  });

  it("is refused when it isn't a photo, whatever it is called", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect/></svg>');
    expect(await cleanPhoto(svg)).toBeNull();
    expect(await cleanPhoto(Buffer.from("<html>not a photo</html>"))).toBeNull();
    expect(await cleanPhoto(Buffer.alloc(0))).toBeNull();
    const whole = await jpeg(400, 400).toBuffer();
    expect(await cleanPhoto(whole.subarray(0, 200))).toBeNull();
    // More points than a phone takes: a small file that would fill the memory.
    expect(await cleanPhoto(await jpeg(6000, 5000).toBuffer())).toBeNull();
  });

  it("never tells the bot's key, not in an error and not in the log", async () => {
    const logged: string[] = [];
    for (const to of [process.stdout, process.stderr])
      vi.spyOn(to, "write").mockImplementation((x) => (logged.push(String(x)), true));
    for (const m of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, m).mockImplementation((...x) => void logged.push(x.map(String).join(" ")));
    const asked = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new TypeError(`fetch failed for ${String(url)}`);
    });
    const err = await photoFromTelegram(api("photos/file_1.jpg"), "f", 1).catch((e: unknown) => e);
    // Not "no photo": whoever asked tries again later.
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(TOKEN);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(String(asked.mock.calls[0]![0])).toContain(TOKEN);
    expect(logged.join("\n")).toContain("photo of a message not read");
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  it("is given up at once when it is too big, gone, or has a strange address", async () => {
    const body = await jpeg(50, 50).toBuffer();
    const asked = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(new Uint8Array(body)));
    expect(await photoFromTelegram(api("photos/a.jpg", 11 * 1024 * 1024), "f", 1)).toBeNull();
    expect(await photoFromTelegram(api(undefined), "f", 1)).toBeNull();
    for (const p of ["../../me", "a b.jpg", "https://x.y/z", "photos/a.jpg?x=1"])
      expect(await photoFromTelegram(api(p), "f", 1)).toBeNull();
    expect(asked).not.toHaveBeenCalled();
    expect(await photoFromTelegram(api("photos/a.jpg"), "f", 1)).not.toBeNull();
    // It says it is small, and isn't.
    asked.mockImplementation(async () => new Response(new Uint8Array(11 * 1024 * 1024)));
    expect(await photoFromTelegram(api("photos/a.jpg"), "f", 1)).toBeNull();
    asked.mockImplementation(async () => new Response("no", { status: 404 }));
    expect(await photoFromTelegram(api("photos/a.jpg"), "f", 1)).toBeNull();
    expect(asked).toHaveBeenCalledTimes(3);
  });
});
