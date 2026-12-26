import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InitDataError, signInitData, verifyInitData } from "./init-data";

const TOKEN = "123456:TEST-bot-token";
const now = new Date("2026-12-04T10:00:00Z");
const authDate = String(Math.floor(now.getTime() / 1000) - 60);
const user = JSON.stringify({ id: 42, first_name: "Abebe", username: "abebe" });

describe("verifyInitData", () => {
  it("accepts correctly signed data and returns the user", () => {
    const raw = signInitData({ auth_date: authDate, query_id: "AAE", user }, TOKEN);
    const result = verifyInitData(raw, TOKEN, { now });
    expect(result.user.id).toBe(42);
    expect(result.user.username).toBe("abebe");
    expect(result.queryId).toBe("AAE");
    expect(result.via).toBe("hash");
  });

  it("rejects data signed with another bot token", () => {
    const raw = signInitData({ auth_date: authDate, user }, "999:other");
    expect(() => verifyInitData(raw, TOKEN, { now })).toThrowError(InitDataError);
  });

  it("rejects tampered fields", () => {
    const raw = signInitData({ auth_date: authDate, user }, TOKEN);
    const tampered = raw.replace("Abebe", "Mallory");
    expect(() => verifyInitData(tampered, TOKEN, { now })).toThrow(/Signature/);
  });

  it("rejects expired data", () => {
    const old = String(Math.floor(now.getTime() / 1000) - 2 * 24 * 3600);
    const raw = signInitData({ auth_date: old, user }, TOKEN);
    expect(() => verifyInitData(raw, TOKEN, { now })).toThrow(/expired/);
  });

  describe("Telegram's own Ed25519 signature", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    /** Fields signed the way Telegram does, with a hash that does NOT fit the bot token. */
    const tgSigned = (fields: Record<string, string>, botId: string) => {
      const check = Object.keys(fields)
        .sort()
        .map((k) => `${k}=${fields[k]}`)
        .join("\n");
      const signature = sign(null, Buffer.from(`${botId}:WebAppData\n${check}`), privateKey).toString(
        "base64url",
      );
      const p = new URLSearchParams({ ...fields, signature, hash: "0".repeat(64) });
      return p.toString();
    };

    it("accepts data Telegram signed for this bot when the hash doesn't match", () => {
      const raw = tgSigned({ auth_date: authDate, user, start_param: "admin" }, "123456");
      const result = verifyInitData(raw, TOKEN, { now, telegramKey: publicKey });
      expect(result.user.id).toBe(42);
      expect(result.startParam).toBe("admin");
      expect(result.via).toBe("signature");
    });

    it("refuses it when signed for another bot, tampered, or signed by someone else", () => {
      const other = tgSigned({ auth_date: authDate, user }, "999");
      expect(() => verifyInitData(other, TOKEN, { now, telegramKey: publicKey })).toThrow(/Signature/);
      const ok = tgSigned({ auth_date: authDate, user }, "123456");
      const tampered = ok.replace("Abebe", "Mallory");
      expect(() => verifyInitData(tampered, TOKEN, { now, telegramKey: publicKey })).toThrow(/Signature/);
      // The real Telegram key doesn't accept our test key's signature.
      expect(() => verifyInitData(ok, TOKEN, { now })).toThrow(/Signature/);
    });

    it("still refuses expired data", () => {
      const old = String(Math.floor(now.getTime() / 1000) - 2 * 24 * 3600);
      const raw = tgSigned({ auth_date: old, user }, "123456");
      expect(() => verifyInitData(raw, TOKEN, { now, telegramKey: publicKey })).toThrow(/expired/);
    });
  });

  it("rejects missing hash and empty input", () => {
    expect(() => verifyInitData("", TOKEN)).toThrow(InitDataError);
    expect(() => verifyInitData(`auth_date=${authDate}&user=${user}`, TOKEN)).toThrow(/hash/);
  });
});
