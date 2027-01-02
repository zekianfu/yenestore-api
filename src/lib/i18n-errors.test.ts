import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { AM_MESSAGES, errorIn, fieldsIn, langOf } from "./i18n-errors";

/** Every fixed sentence passed to `new ApiError(status, "code", "…")` in the server's code. */
function fixedMessages(): string[] {
  const root = join(__dirname, "..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) files.push(p);
    }
  };
  walk(root);
  const found = new Set<string>();
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/new ApiError\(\s*\d+,\s*"[a-z_]+",\s*"((?:[^"\\]|\\.)*)"/g))
      found.add(m[1]!);
    // The short helpers for form messages: wrong("field", "…"), invalid("…", "field"), bad("…").
    for (const m of text.matchAll(
      /\b(?:wrong|invalid|bad)\(\s*(?:"[a-zA-Z.]+",\s*)?"([A-Z](?:[^"\\]|\\.)* (?:[^"\\]|\\.)*)"/g,
    ))
      found.add(m[1]!);
  }
  return [...found];
}

describe("error messages in Amharic", () => {
  it("every fixed error sentence in the code has an Amharic line", () => {
    const missing = fixedMessages().filter((m) => !AM_MESSAGES[m]);
    expect(missing).toEqual([]);
  });

  it("the plan limit message, deleted products included, is in Amharic", () => {
    expect(
      errorIn(
        "am",
        "Your Basic plan shows up to 50 products, and products deleted this month still count. Hide one, or choose a bigger plan.",
      ),
    ).toBe("የBasic ዕቅድዎ እስከ 50 ምርቶች ያሳያል፤ በዚህ ወር የተሰረዙ ምርቶችም ይቆጠራሉ። አንዱን ይደብቁ፣ ወይም ትልቅ ዕቅድ ይምረጡ።");
  });

  it("ad messages keep the search word and put the date in Amharic", () => {
    const jan4 = new Intl.DateTimeFormat("am-ET", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(2027, 0, 4, 12)));
    expect(
      errorIn(
        "am",
        'Another shop has "iphone" at the top of search from Mon, 4 Jan 2027, 09:30 until Thu, 7 Jan 2027, 20:00. Choose other words or another time.',
      ),
    ).toBe(
      `ሌላ ሱቅ "iphone"ን ከ${jan4} 09:30 እስከ ${jan4.replace("4", "7")} 20:00 በፍለጋ አናት ይዟል። ሌሎች ቃላት ወይም ሌላ ጊዜ ይምረጡ።`,
    );
    const banner = errorIn(
      "am",
      "All 3 banner places are taken at Mon, 4 Jan 2027, 18:00 (Bole Mobile, Kidus Fashion, Yene Store). Approve it when there is room, or reject it.",
    );
    expect(banner).toBe(
      `ሁሉም 3 የባነር ቦታዎች ${jan4} 18:00 ላይ ተይዘዋል (Bole Mobile, Kidus Fashion, Yene Store)። ቦታ ሲኖር ያጽድቁት፣ ወይም ውድቅ ያድርጉት።`,
    );
    // A banner booked for a time when every place is taken (refused before paying).
    expect(
      errorIn("am", "All 1 banner places are taken at Mon, 4 Jan 2027, 18:00. Choose another start."),
    ).toBe(`ሁሉም 1 የባነር ቦታዎች ${jan4} 18:00 ላይ ተይዘዋል። ሌላ የሚጀምርበት ጊዜ ይምረጡ።`);
    expect(
      errorIn("am", "Ads are switched off now. Change an ad's time when ads are back on, or stop it."),
    ).not.toContain("switched");
    // A time that can't be read keeps the whole sentence English.
    const odd = 'Your shop already has "x" at the top of search until soon. Choose a start after that.';
    expect(errorIn("am", odd)).toBe(odd);
    // The badge message still works the old way.
    expect(errorIn("am", "You can apply again from 4 Jan 2027.")).not.toContain("Jan");
  });

  it("reads the app's language, English otherwise", () => {
    expect(langOf("am")).toBe("am");
    expect(langOf("am-ET,am;q=0.9")).toBe("am");
    expect(langOf("en-US")).toBe("en");
    expect(langOf("amx")).toBe("en");
    expect(langOf(undefined)).toBe("en");
  });

  it("fills in numbers and names, and keeps unknown messages in English", () => {
    expect(errorIn("am", "At most 8 photos.")).toBe("ቢበዛ 8 ፎቶዎች።");
    expect(
      errorIn("am", "Your Pro plan allows 5 people on the team. Choose a bigger plan to add more."),
    ).toBe("የPro ዕቅድዎ በቡድኑ ውስጥ 5 ሰዎችን ይፈቅዳል። ተጨማሪ ለመጨመር ትልቅ ዕቅድ ይምረጡ።");
    expect(errorIn("am", "Job not found.")).toBe("ሥራው አልተገኘም።");
    expect(errorIn("am", "Something brand new.")).toBe("Something brand new.");
    expect(errorIn("am", "Policies can be up to 1500 characters.")).toBe("የሱቁ ደንቦች እስከ 1500 ፊደላት ሊሆን ይችላል።");
    expect(errorIn("am", "Something can be up to 10 characters.")).toBe(
      "Something can be up to 10 characters.",
    );
    expect(errorIn("am", "constructor")).toBe("constructor");
    expect(errorIn("en", "Shop not found.")).toBe("Shop not found.");
    expect(fieldsIn("am", { name: "Give the product a name.", feature: "uploads", n: 3 })).toEqual({
      name: "ለምርቱ ስም ይስጡ።",
      feature: "uploads",
      n: 3,
    });
  });

  it("writes re-apply dates in Amharic, or keeps the whole sentence English", () => {
    const am = new Intl.DateTimeFormat("am-ET", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
    const sep24 = am.format(new Date(Date.UTC(2027, 8, 24, 12)));
    for (const written of ["Fri Sep 24 2027", "24 Sept 2027", "24 September 2027"])
      expect(errorIn("am", `You can apply again from ${written}.`)).toBe(`ከ${sep24} ጀምሮ እንደገና ማመልከት ይችላሉ።`);
    expect(errorIn("am", "You can apply again from 24 Sept.")).toBe("You can apply again from 24 Sept.");
  });

  it("a real error answer comes back in Amharic when the app asks for it", async () => {
    const app = createApp();
    const am = await app.request("/v1/session", { method: "POST", headers: { "Accept-Language": "am" } });
    const en = await app.request("/v1/session", { method: "POST" });
    const words = async (r: Response) => ((await r.json()) as { error: { message: string } }).error.message;
    expect(am.status).toBe(en.status);
    expect(await words(en)).toBe("Send a JSON body.");
    expect(await words(am)).toBe("የJSON መልእክት ይላኩ።");
  });

  it("a too-large body is answered in a way the app can read (CORS headers), in Amharic", async () => {
    const app = createApp();
    const res = await app.request("/v1/session", {
      method: "POST",
      headers: {
        Origin: "http://localhost:5180",
        "Accept-Language": "am",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ x: "a".repeat(70 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5180");
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("ጥያቄው በጣም ትልቅ ነው");
  });

  it("the browser's pre-check allows every method the app uses, PATCH included", async () => {
    const app = createApp();
    const res = await app.request("/v1/shops/bole-mobile/follow", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5180", "Access-Control-Request-Method": "PATCH" },
    });
    expect(res.status).toBe(204);
    const allowed = (res.headers.get("access-control-allow-methods") ?? "").split(",").map((m) => m.trim());
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) expect(allowed).toContain(m);
  });
});

describe("price and fee changes", () => {
  it("are told in Amharic, with the new amount", () => {
    expect(errorIn("am", "The price is now ETB 900. Check it and send again.")).toBe(
      "ዋጋው አሁን 900 ብር ነው። ያረጋግጡና እንደገና ይላኩ።",
    );
    expect(errorIn("am", "The opening fee is now ETB 1,200. Check it and send again.")).toContain("1,200 ብር");
    expect(
      errorIn(
        "am",
        'This shop is free for life and owes nothing. Reject this payment with "Money received, send it back" on.',
      ),
    ).toContain("ነፃ");
  });
});
