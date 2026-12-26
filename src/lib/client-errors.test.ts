import { describe, expect, it } from "vitest";
import { scrubClientText } from "./client-errors";

describe("scrubClientText", () => {
  it("cuts Telegram's sign-in data and link tokens out of URLs", () => {
    const s = scrubClientText(
      "at f (https://app.example/assets/index.js?v=2#tgWebAppData=user%3D%7B%22id%22%3A1%7D:10:5)",
      500,
    );
    expect(s).toBe("at f (https://app.example/assets/index.js)");
  });
  it("hides phone numbers and long ids", () => {
    expect(scrubClientText("Order for +251 911 000 010 by 123456789 failed", 500)).toBe(
      "Order for … by … failed",
    );
  });
  it("cuts sign-in data and join tokens written without ? or #", () => {
    expect(scrubClientText("bad initData query_id=AAE1&user=%7B%22first%22%7D&hash=abcdef0123", 500)).toBe(
      "bad initData query_id=…&user=…&hash=…",
    );
    expect(scrubClientText("GET /v1/join/AbCdEf0123456789xy failed; /v1/staff-join/Zz99 too", 500)).toBe(
      "GET /v1/join/… failed; /v1/staff-join/… too",
    );
  });
  it("keeps short numbers, joins lines and cuts long text", () => {
    expect(scrubClientText("line 12\nline 13", 500)).toBe("line 12 | line 13");
    expect(scrubClientText("a".repeat(20), 10)).toBe(`${"a".repeat(10)}…`);
    expect(scrubClientText(undefined, 10)).toBeUndefined();
  });
});
