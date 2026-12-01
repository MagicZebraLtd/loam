// A setting an admin clears must stay cleared across a restart, whatever config.json says, and a save whose
// row can't be stored must change nothing.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApp } from "./app.js";
import type { LoamApp } from "./app.js";
import { openStore } from "./db.js";
import { cleanups, makeApp, newSession, reopenApp, teardownApps } from "./test-support/app-harness.js";

afterEach(teardownApps);

const PANIC_TOKEN = "panic-token-0123456789";
const SYNC_TOKEN = "sync-token-0123456789";

type AdminConfig = {
  node: { name: string };
  retention: { messageTtlMs?: number };
  sync: { token?: string };
  security: { profile: string };
  llm: { ollama: { systemPrompt?: string }; openai: { apiKeySet?: boolean } };
};

/** Save a config change as the admin and expect it to be accepted. */
async function save(app: LoamApp, cookie: string, payload: unknown): Promise<void> {
  const response = await app.server.inject({ method: "PATCH", url: "/api/admin/config", headers: { cookie }, payload: payload as object });
  expect(response.statusCode).toBe(200);
}

/** The config as the admin page reads it. */
async function adminConfig(app: LoamApp, cookie: string): Promise<AdminConfig> {
  const response = await app.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie } });
  expect(response.statusCode).toBe(200);
  return response.json() as AdminConfig;
}

/** Fire the unauthenticated panic route with a token. */
async function panic(app: LoamApp, token: string): Promise<number> {
  return (await app.server.inject({ method: "POST", url: "/api/panic", payload: { token } })).statusCode;
}

describe("settings an admin cleared", () => {
  it("stay cleared after a restart although config.json still sets them", async () => {
    const { app, dataDir } = await makeApp({
      retention: { messageTtlMs: 3_600_000 },
      killSwitch: { enabled: true, panicToken: PANIC_TOKEN },
      sync: { token: SYNC_TOKEN },
      llm: { ollama: { systemPrompt: "be brief" }, openai: { baseUrl: "https://chat.example/v1", apiKey: "sk-file-key" } },
    });
    const admin = await newSession(app);
    expect(admin.isAdmin).toBe(true);
    const before = await adminConfig(app, admin.cookie);
    expect(before.retention.messageTtlMs).toBe(3_600_000);
    expect(before.llm.openai.apiKeySet).toBe(true);

    await save(app, admin.cookie, {
      retention: { messageTtlMs: null },
      killSwitch: { panicToken: "" },
      sync: { token: "" },
      llm: { ollama: { systemPrompt: "" }, openai: { apiKey: "" } },
    });

    const reopened = await reopenApp(app, dataDir);
    const after = await adminConfig(reopened, admin.cookie);
    expect(after.retention.messageTtlMs).toBeUndefined();
    expect(after.sync.token).toBeUndefined();
    expect(after.llm.ollama.systemPrompt).toBeUndefined();
    expect(after.llm.openai.apiKeySet).toBe(false);
    // The removed panic token no longer wipes the node. (The route answers 404 for any wrong token.)
    expect(await panic(reopened, PANIC_TOKEN)).toBe(404);
  });

  it("keeps a setting config.json gives when the save cleared something else", async () => {
    const { app, dataDir } = await makeApp({
      retention: { messageTtlMs: 3_600_000 },
      killSwitch: { enabled: true, panicToken: PANIC_TOKEN },
    });
    const admin = await newSession(app);
    await save(app, admin.cookie, { retention: { messageTtlMs: null } });

    const reopened = await reopenApp(app, dataDir);
    expect((await adminConfig(reopened, admin.cookie)).retention.messageTtlMs).toBeUndefined();
    // The panic token wasn't cleared, so it still works: the save stored it with everything else.
    expect(await panic(reopened, PANIC_TOKEN)).toBe(200);
  });

  it("doesn't get a named profile's retention time back from config.json under a row an older build saved as custom", async () => {
    // A hardened network takes no cookie sessions, so this one is driven through the host's own API, which
    // saves through the same code as the admin page.
    const { app, dataDir } = await makeApp({ security: { profile: "hardened" } });
    expect(app.host.config().retention.messageTtlMs).toBe(3_600_000);
    expect(app.host.updateConfig({ security: { profile: "custom" }, retention: { messageTtlMs: null } }).ok).toBe(true);
    await app.close();

    // 0.7.0 and earlier wrote the row with `JSON.stringify`, which leaves a cleared retention time out.
    const store = openStore(join(dataDir, "loam.db"));
    const row = JSON.parse(store.getConfigValue("config") ?? "{}") as { retention: Record<string, unknown>; security: { profile: string } };
    expect(row.security.profile).toBe("custom");
    delete row.retention.messageTtlMs;
    store.setConfigValue("config", JSON.stringify(row));
    store.close();

    const reopened = await buildApp({ requireRulesAcceptance: false, dataDir, logger: false });
    cleanups.push(() => reopened.close());
    const after = reopened.host.config();
    expect(after.security.profile).toBe("custom");
    expect(after.retention.messageTtlMs).toBeUndefined();
  });

  it("still applies config.json's named profile when the stored row names none", async () => {
    // The row an Emergency Reset leaves on a node set up by config.json alone holds only the sync pause.
    const dataDir = mkdtempSync(join(tmpdir(), "loam-app-test-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ security: { profile: "hardened" } }));
    const store = openStore(join(dataDir, "loam.db"));
    store.setConfigValue("config", JSON.stringify({ sync: { enabled: false } }));
    store.close();

    const app = await buildApp({ requireRulesAcceptance: false, dataDir, logger: false });
    cleanups.push(() => app.close());
    const config = app.host.config();
    expect(config.security.profile).toBe("hardened");
    expect(config.retention.messageTtlMs).toBe(3_600_000);
  });

  it("says at start-up which config.json settings the saved ones clear", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true, panicToken: PANIC_TOKEN }, sync: { token: SYNC_TOKEN } });
    const admin = await newSession(app);
    await save(app, admin.cookie, { killSwitch: { panicToken: "" } });
    await app.close();

    const logs: string[] = [];
    const reopened = await buildApp({
      requireRulesAcceptance: false,
      dataDir,
      logger: true,
      logStream: { write: (line) => void logs.push(line) },
    });
    cleanups.push(() => reopened.close());
    const warning = logs.find((line) => line.includes("an admin cleared"));
    expect(warning).toContain("killSwitch.panicToken");
    expect(warning).not.toContain("sync.token");
    expect(warning).not.toContain(PANIC_TOKEN);
  });
});

describe("a settings save that can't be stored", () => {
  it("answers 500 and changes nothing", async () => {
    const { app, dataDir } = await makeApp();
    const admin = await newSession(app);
    const nameBefore = (await adminConfig(app, admin.cookie)).node.name;

    const write = vi.spyOn(app.store, "setConfigValue").mockImplementation(() => {
      throw new Error("disk full");
    });
    const refused = await app.server.inject({
      method: "PATCH",
      url: "/api/admin/config",
      headers: { cookie: admin.cookie },
      payload: { node: { name: "Renamed" }, access: { joinPolicy: "approval" } },
    });
    write.mockRestore();
    expect(refused.statusCode).toBe(500);

    const live = (await app.server.inject({ method: "GET", url: "/api/config", headers: { cookie: admin.cookie } })).json() as {
      networkConfig: { nodeName: string };
    };
    expect(live.networkConfig.nodeName).toBe(nameBefore);

    const reopened = await reopenApp(app, dataDir);
    expect((await adminConfig(reopened, admin.cookie)).node.name).toBe(nameBefore);
  });
});
