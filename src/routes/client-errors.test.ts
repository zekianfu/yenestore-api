import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { log } from "../lib/logger";

const post = (body: unknown, ip = "203.0.113.7") =>
  createApp().request("/v1/client-errors", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
    body: JSON.stringify(body),
  });

afterEach(() => vi.restoreAllMocks());

describe("POST /v1/client-errors", () => {
  it("needs no session and logs the cleaned report", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const res = await post({
      kind: "crash",
      page: "product",
      message: "Cannot read 'price' for +251911000010",
      stack: "at P (https://app/x.js#tgWebAppData=secret)",
    });
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledWith("app error", {
      kind: "crash",
      page: "product",
      message: "Cannot read 'price' for …",
      stack: "at P (https://app/x.js)",
    });
  });

  it("refuses a page name that isn't a plain word", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const res = await post({ kind: "crash", message: "x", page: "<script>" });
    expect(res.status).toBe(422);
  });

  it("stops logging after 20 reports from one address in 10 minutes", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    for (let i = 0; i < 25; i++)
      expect((await post({ kind: "error", message: `e${i}` }, "198.51.100.9")).status).toBe(204);
    expect(warn.mock.calls.filter((c) => c[0] === "app error")).toHaveLength(20);
  });
});

describe("POST /v1/client-errors as plain text", () => {
  it("reads the JSON inside a text/plain body (no CORS preflight from the app)", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const res = await createApp().request("/v1/client-errors", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Forwarded-For": "192.0.2.44" },
      body: JSON.stringify({ kind: "error", message: "plain" }),
    });
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledWith("app error", expect.objectContaining({ message: "plain" }));
  });
});
