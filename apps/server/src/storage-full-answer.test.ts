// When the host's disk fills while the node runs, every write fails inside SQLite. The member must get an
// answer that names the cause (507 `storage_unavailable`), not the generic 500, and nothing half-written may
// be served. Any other failure keeps the generic 500.
import { afterEach, describe, expect, it } from "vitest";

import type { LoamApp } from "./app.js";
import { makeApp, newSession, teardownApps } from "./test-support/app-harness.js";

afterEach(teardownApps);

/** Post a channel message as `cookie`. */
function post(app: LoamApp, cookie: string, body: string) {
  return app.server.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { type: "channelPost", channelId: "general", body },
  });
}

/** The bodies of the messages the node serves in #general. */
async function servedBodies(app: LoamApp, cookie: string): Promise<string[]> {
  const response = await app.server.inject({ method: "GET", url: "/api/messages/general", headers: { cookie } });
  expect(response.statusCode).toBe(200);
  return (response.json() as { body?: string }[]).map((message) => message.body ?? "");
}

describe("a write that fails because the host's storage is full", () => {
  const fullDiskErrors = {
    // node:sqlite (the unencrypted driver) reports SQLITE_FULL as its numeric result code.
    "node:sqlite": () => Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 }),
    // better-sqlite3-multiple-ciphers (the encrypted driver) names the code.
    "better-sqlite3": () => Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }),
  };

  for (const [driver, fullDisk] of Object.entries(fullDiskErrors)) {
    it(`answers 507 storage_unavailable for ${driver}'s full-disk error and stores nothing`, async () => {
      const { app } = await makeApp();
      const alice = await newSession(app);
      app.store.insertMessage = () => {
        throw fullDisk();
      };

      const response = await post(app, alice.cookie, "will not fit");

      expect(response.statusCode).toBe(507);
      expect(response.json()).toEqual({
        error: "The host's storage is full or can't be written to",
        code: "storage_unavailable",
      });
      expect(await servedBodies(app, alice.cookie)).not.toContain("will not fit");
    });
  }

  it("keeps the generic 500 internal_error for any other failure", async () => {
    const { app } = await makeApp();
    const alice = await newSession(app);
    app.store.insertMessage = () => {
      throw new Error("boom");
    };

    const response = await post(app, alice.cookie, "goes nowhere");

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal server error", code: "internal_error" });
    expect(await servedBodies(app, alice.cookie)).not.toContain("goes nowhere");
  });
});
