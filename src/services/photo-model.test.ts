import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** The photo process itself. Its model (24 MB) is not in the repository, so here it never gets one. */
let server: Server;
let gives: (res: import("node:http").ServerResponse) => void;
let asked = 0;
let dir: string;
let m: typeof import("./photo-model");

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "photo-model-"));
  vi.spyOn(os, "tmpdir").mockReturnValue(dir);
  server = createServer((_, res) => {
    asked++;
    gives(res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.PHOTO_MODEL_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/model`;
  vi.resetModules();
  m = await import("./photo-model");
});
afterAll(() => {
  delete process.env.PHOTO_MODEL_URL;
  server.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
beforeEach(() => {
  asked = 0;
  m.forgetFailures();
});

describe("the photo process", () => {
  it("never starts with another file than its own, and the server goes on", async () => {
    gives = (res) => res.end("not the model");
    await m.startModel();
    expect(m.modelReady()).toBe(false);
    expect(asked).toBe(1);
    // Not asked for again at once.
    await m.startModel();
    expect(asked).toBe(1);
    expect(await m.askModel({ do: "read", rgb: new Uint8Array(3) })).toBeNull();
  });

  it("stops reading a file that is too long", async () => {
    let sent = 0;
    gives = (res) => {
      const more = () => {
        if (res.destroyed) return;
        sent += 1_000_000;
        res.write(Buffer.alloc(1_000_000));
        setTimeout(more, 1);
      };
      more();
    };
    await m.startModel();
    expect(m.modelReady()).toBe(false);
    expect(sent).toBeLessThan(60_000_000);
  });

  it("gives up for now when the file isn't there", async () => {
    gives = (res) => {
      res.statusCode = 404;
      res.end();
    };
    await m.startModel();
    expect(m.modelReady()).toBe(false);
    m.stopModel();
  });
});
