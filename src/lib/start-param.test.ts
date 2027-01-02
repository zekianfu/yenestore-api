import { describe, expect, it } from "vitest";
import {
  adminReturnLink,
  depositLink,
  homeLink,
  isValidShopCode,
  parseStartParam,
  productLink,
  sharedLink,
} from "./start-param";

describe("Yene Store's own link", () => {
  it("is Telegram's main Mini App link, and opening it lands on the marketplace home", () => {
    expect(homeLink("yenestorebot")).toBe("https://t.me/yenestorebot?startapp");
    // Telegram sends no start value for a bare ?startapp, or an empty one.
    expect(parseStartParam(undefined)).toEqual({ kind: "home" });
    expect(parseStartParam("")).toEqual({ kind: "home" });
  });
});

describe("parseStartParam", () => {
  it("reads every link shape from plan section 3.2", () => {
    expect(parseStartParam(undefined)).toEqual({ kind: "home" });
    expect(parseStartParam("bole-mobile")).toEqual({ kind: "shop", code: "bole-mobile" });
    expect(parseStartParam("bole-mobile_p8K3fQa")).toEqual({
      kind: "product",
      code: "bole-mobile",
      productId: "8K3fQa",
    });
    expect(parseStartParam("bole_pAbC234")).toEqual({ kind: "product", code: "bole", productId: "AbC234" });
    expect(parseStartParam("bole_oAbCdEfGh23")).toEqual({
      kind: "order",
      code: "bole",
      orderId: "AbCdEfGh23",
    });
    expect(parseStartParam("bole_pAbC234_eabcd2345")).toEqual({
      kind: "product",
      code: "bole",
      productId: "AbC234",
      sharer: "abcd2345",
    });
    expect(sharedLink(productLink("y", "bole", "AbC234"), "abcd2345")).toBe(
      "https://t.me/y?startapp=bole_pAbC234_eabcd2345",
    );
    expect(parseStartParam("deals")).toEqual({ kind: "deals" });
    expect(parseStartParam("earnings")).toEqual({ kind: "earnings" });
    expect(parseStartParam("manage_bole_deals")).toMatchObject({ kind: "manage", page: "deals" });
    expect(parseStartParam("manage_bole_earn")).toMatchObject({ kind: "manage", page: "earn" });
    expect(parseStartParam("admin_d12")).toEqual({ kind: "admin", dealId: 12 });
    for (const bad of ["bole_pAbC234_e", "bole_pAbC234_eabc", "admin_d0", "deals_1"])
      expect(parseStartParam(bad), bad).toEqual({ kind: "unknown" });
    // The bot's own buttons must open what they say (the deposit to bid, and one to send back).
    const start = (link: string) => parseStartParam(link.split("startapp=")[1]);
    expect(start(depositLink("y"))).toEqual({ kind: "deposit" });
    expect(start(adminReturnLink("y", 12))).toEqual({ kind: "admin", returnId: 12 });
    expect(isValidShopCode("deposit")).toBe(false);
    expect(isValidShopCode("deals")).toBe(false);
    expect(parseStartParam("manage")).toEqual({ kind: "manage" });
    expect(parseStartParam("manage_bole")).toEqual({ kind: "manage", code: "bole" });
    expect(parseStartParam("manage_bole_o12")).toEqual({ kind: "manage", code: "bole", orderNumber: 12 });
    expect(parseStartParam("manage_bole_team")).toEqual({ kind: "manage", code: "bole", page: "team" });
    expect(parseStartParam("apply")).toEqual({ kind: "apply" });
    expect(parseStartParam("alerts")).toEqual({ kind: "alerts" });
    expect(parseStartParam("alerts_12")).toEqual({ kind: "alerts", alertId: 12 });
    for (const bad of ["alerts_0", "alerts_x", "alerts_12_3", "alerts_012"])
      expect(parseStartParam(bad), bad).toEqual({ kind: "unknown" });
    expect(isValidShopCode("alerts")).toBe(false);
    expect(parseStartParam("admin")).toEqual({ kind: "admin" });
    expect(parseStartParam("admin_r12")).toEqual({ kind: "admin", requestId: 12 });
    expect(parseStartParam("admin_sAbCdEfGh12345678")).toEqual({
      kind: "staffJoin",
      token: "AbCdEfGh12345678",
    });
    for (const bad of ["admin_sShort", "admin_sAbCdEfGh123456789", "admin_sAbCdEfGh1234567!", "admin_s"])
      expect(parseStartParam(bad), bad).toEqual({ kind: "unknown" });
    for (const bad of ["admin_r0", "admin_r", "admin_12", "admin_r1_x", "admin_r01"])
      expect(parseStartParam(bad)).toEqual({ kind: "unknown" });
    expect(parseStartParam("join_abcdefgh12345678")).toEqual({ kind: "join", token: "abcdefgh12345678" });
  });

  it("refuses anything else", () => {
    for (const v of [
      "Bole",
      "bo",
      "bole_x",
      "bole_p123",
      "bole_p8K3fQ_x",
      "manage_bole_o0",
      "manage_Bole",
      "join_short",
      "bole.mobile",
      "-bole",
    ]) {
      expect(parseStartParam(v)).toEqual({ kind: "unknown" });
    }
  });
});

describe("isValidShopCode", () => {
  it("follows the code rules", () => {
    expect(isValidShopCode("bole-mobile")).toBe(true);
    expect(isValidShopCode("merkato2")).toBe(true);
    for (const v of ["ab", "1bole", "bole--mobile", "Bole", "bole_mobile", "admin", "joinus", "apply-now"]) {
      expect(isValidShopCode(v)).toBe(false);
    }
  });

  it("a thing, the seller's page, a question, and the team's links to them", () => {
    expect(parseStartParam("thing_Ab3dE9")).toEqual({ kind: "thing", thingId: "Ab3dE9" });
    expect(parseStartParam("sell")).toEqual({ kind: "sell" });
    expect(parseStartParam("question_12")).toEqual({ kind: "question", questionId: 12 });
    expect(parseStartParam("admin_t12")).toEqual({ kind: "admin", thingId: 12 });
    expect(parseStartParam("admin_c12")).toEqual({ kind: "admin", problemId: 12 });
    expect(parseStartParam("manage_hana-bags_problems")).toEqual({
      kind: "manage",
      code: "hana-bags",
      page: "problems",
    });
    for (const bad of ["question_0", "question_x", "admin_t0", "thing_ab", "sell_1"])
      expect(parseStartParam(bad)).toEqual({ kind: "unknown" });
    for (const taken of ["thing", "things", "sell", "question", "questions"])
      expect(isValidShopCode(taken)).toBe(false);
    // A shop that took the word before keeps its own item links.
    expect(parseStartParam("thing_pAb3dE9")).toMatchObject({ kind: "product", code: "thing" });
  });
});
