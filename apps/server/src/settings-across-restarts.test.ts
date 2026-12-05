// A setting an admin saved is the setting the node runs after a restart, and after an Emergency Reset and a
// restart. Five shapes of config.json crossed with eight sequences of saves (profiles named and dropped,
// values cleared, the chat service moved, sync dropped, an on-device edit), on a node that keeps its database
// and on one whose database is new at every start (an ephemeral key), where config.json is the only place a
// save can outlive the database.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildApp, type AppOptions, type LoamApp } from "./app.js";
import { cleanups, makeApp, teardownApps } from "./test-support/app-harness.js";

afterEach(teardownApps);

const PANIC = "panic-token-0123456789";
const SYNC = "sync-token-0123456789";

async function restart(app: LoamApp, dataDir: string, opts: Partial<AppOptions> = {}): Promise<LoamApp> {
  await app.close();
  const next = await buildApp({ requireRulesAcceptance: false, dataDir, logger: false, ...opts });
  cleanups.push(() => next.close());
  return next;
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const variants: Record<string, unknown> = {
  none: undefined,
  hardenedFile: { security: { profile: "hardened" } },
  richFile: {
    retention: { messageTtlMs: 3_600_000 },
    killSwitch: { enabled: true, panicToken: PANIC },
    sync: { enabled: true, token: SYNC, peers: [{ url: "http://192.0.2.1:3000" }] },
    llm: { openai: { enabled: true, baseUrl: "https://chat.example/v1", apiKey: "sk-file" }, ollama: { systemPrompt: "be brief" } },
  },
  hardenedPlusTtl: { security: { profile: "hardened" }, retention: { messageTtlMs: 86_400_000 } },
  standardMesh: { security: { profile: "standard" }, mesh: { enabled: true, maxSealedPullPerRound: 10 }, llm: { onDevice: { enabled: false, model: "m" } } },
};

const sequences: Record<string, unknown[]> = {
  rename: [{ node: { name: "renamed" } }],
  hardenedThenCustomKeep: [
    { security: { profile: "hardened" } },
    { security: { profile: "custom" } },
    { retention: { messageTtlMs: null }, killSwitch: { enabled: false } },
  ],
  standard: [{ security: { profile: "standard" } }],
  customClearAll: [
    { security: { profile: "custom" }, retention: { messageTtlMs: null }, access: { joinPolicy: "open" }, killSwitch: { enabled: false, panicToken: "" } },
  ],
  moveService: [{ llm: { openai: { baseUrl: "https://other.example/v1" } } }],
  dropSync: [{ sync: { token: "", peers: [] } }],
  openThenCustom: [{ security: { profile: "open" } }, { security: { profile: "custom" } }],
  onDeviceEdit: [{ llm: { onDevice: { enabled: true, model: "x" } } }],
};

describe("plaintext node: a restart changes nothing an admin saved", () => {
  for (const [variantName, variant] of Object.entries(variants)) {
    for (const [sequenceName, sequence] of Object.entries(sequences)) {
      it(`${variantName} / ${sequenceName}`, async () => {
        const { app, dataDir } = await makeApp(variant);
        for (const update of sequence) {
          app.host.updateConfig(update as never);
        }
        const before = plain(app.host.config());
        const next = await restart(app, dataDir);
        expect(plain(next.host.config())).toEqual(before);
      });
    }
  }
});

describe("plaintext node: reset, then restart, changes only sync.enabled", () => {
  for (const [variantName, variant] of Object.entries(variants)) {
    for (const [sequenceName, sequence] of Object.entries(sequences)) {
      it(`${variantName} / ${sequenceName}`, async () => {
        const { app, dataDir } = await makeApp(variant);
        for (const update of sequence) {
          app.host.updateConfig(update as never);
        }
        const before = plain(app.host.config()) as { sync: { enabled: boolean } };
        const result = await app.emergencyReset();
        expect(result.complete).toBe(true);
        const afterReset = plain(app.host.config());
        const next = await restart(app, dataDir);
        const after = plain(next.host.config());
        expect(after).toEqual(afterReset);
        expect(after).toEqual({ ...before, sync: { ...before.sync, enabled: false } });
      });
    }
  }
});

describe("ephemeral-key node: the database is new at every start, the settings are not", () => {
  const ephemeral = { ephemeralDbKey: true, dbEncryptionMode: "ephemeral" as const };

  it("keeps what an admin saved across a restart", async () => {
    const { app, dataDir } = await makeApp(undefined, ephemeral);
    const saved = app.host.updateConfig({
      node: { name: "night shelter" },
      access: { joinPolicy: "approval" },
      retention: { messageTtlMs: 3_600_000 },
      killSwitch: { enabled: true, panicToken: PANIC },
    } as never);
    expect(saved.ok).toBe(true);
    const before = plain(app.host.config());
    const next = await restart(app, dataDir, ephemeral);
    expect(plain(next.host.config())).toEqual(before);
    // The panic token went into the file as its hash, as it is held in memory.
    const file = readFileSync(join(dataDir, "config.json"), "utf8");
    expect(file).not.toContain(PANIC);
    expect(file).toContain("scrypt:");
  });

  /** Everything but the two things a plain file is not given: see the cases below. */
  const withoutBearerSecrets = (config: unknown): unknown => {
    const copy = plain(config) as { sync: Record<string, unknown>; llm: { openai: Record<string, unknown> } };
    delete copy.sync.enabled;
    delete copy.sync.token;
    delete copy.llm.openai.enabled;
    delete copy.llm.openai.apiKeySet;
    return copy;
  };

  for (const [variantName, variant] of Object.entries(variants)) {
    for (const [sequenceName, sequence] of Object.entries(sequences)) {
      it(`${variantName} / ${sequenceName}`, async () => {
        const { app, dataDir } = await makeApp(variant, ephemeral);
        for (const update of sequence) {
          app.host.updateConfig(update as never);
        }
        const before = app.host.config();
        const next = await restart(app, dataDir, ephemeral);
        expect(withoutBearerSecrets(next.host.config())).toEqual(withoutBearerSecrets(before));
      });
    }
  }

  it("does not copy a sync token set from the admin page into the plain file, and writes sync as off", async () => {
    const { app, dataDir } = await makeApp(undefined, ephemeral);
    expect(app.host.updateConfig({ sync: { enabled: true, token: SYNC, peers: [{ url: "http://192.0.2.1:3000" }] } } as never).ok).toBe(true);
    expect(readFileSync(join(dataDir, "config.json"), "utf8")).not.toContain(SYNC);
    const next = await restart(app, dataDir, ephemeral);
    const sync = (next.host.config() as { sync: { enabled: boolean; peers: unknown[] } }).sync;
    // Sync with no token would be open to any peer: off, with the peer kept, until the admin sets it up again.
    expect({ enabled: sync.enabled, peers: sync.peers.length }).toEqual({ enabled: false, peers: 1 });
  });

  it("keeps a sync token and a chat key that config.json already held", async () => {
    const { app, dataDir } = await makeApp(variants.richFile, ephemeral);
    expect(app.host.updateConfig({ node: { name: "renamed" } } as never).ok).toBe(true);
    const file = readFileSync(join(dataDir, "config.json"), "utf8");
    expect(file).toContain(SYNC);
    expect(file).toContain("sk-file");
    const before = plain(app.host.config());
    const next = await restart(app, dataDir, ephemeral);
    expect(plain(next.host.config())).toEqual(before);
  });

  it("does not copy a chat key pasted into the admin page into the plain file, and writes that service as off", async () => {
    const { app, dataDir } = await makeApp(undefined, ephemeral);
    expect(
      app.host.updateConfig({ llm: { openai: { enabled: true, baseUrl: "https://chat.example/v1", model: "m", apiKey: "sk-from-the-page" } } } as never).ok,
    ).toBe(true);
    expect(readFileSync(join(dataDir, "config.json"), "utf8")).not.toContain("sk-from-the-page");
    const next = await restart(app, dataDir, ephemeral);
    const openai = (next.host.config() as { llm: { openai: { enabled: boolean; baseUrl: string; apiKeySet?: boolean } } }).llm.openai;
    expect({ enabled: openai.enabled, baseUrl: openai.baseUrl, keySet: openai.apiKeySet === true }).toEqual({
      enabled: false,
      baseUrl: "https://chat.example/v1",
      keySet: false,
    });
  });

  it("a reset's sync pause survives the admin removing the peers and a restart", async () => {
    const { app, dataDir } = await makeApp({ sync: { enabled: true, peers: [{ url: "http://192.0.2.1:3000" }] } }, ephemeral);
    expect((await app.emergencyReset()).complete).toBe(true);
    const afterReset = await restart(app, dataDir, ephemeral);
    expect((afterReset.host.config() as { sync: { enabled: boolean } }).sync.enabled).toBe(false);
    expect(afterReset.host.updateConfig({ sync: { peers: [] } } as never).ok).toBe(true);
    const again = await restart(afterReset, dataDir, ephemeral);
    const sync = (again.host.config() as { sync: { enabled: boolean; peers: unknown[] } }).sync;
    expect({ enabled: sync.enabled, peers: sync.peers.length }).toEqual({ enabled: false, peers: 0 });
  });
});

describe("llm.onDevice write-through", () => {
  it("does not undo what the launcher wrote to config.json since boot", async () => {
    const { app, dataDir } = await makeApp({ llm: { onDevice: { enabled: true, modelPath: "/models/a.gguf", model: "A" } } });
    const file = join(dataDir, "config.json");
    // The launcher's model manager switches to model B while the node runs (main.js `loam-model-set-active`).
    const current = JSON.parse(readFileSync(file, "utf8")) as { llm: { onDevice: Record<string, unknown> } };
    current.llm.onDevice = { enabled: true, modelPath: "/models/b.gguf", model: "B" };
    writeFileSync(file, JSON.stringify(current));
    // An admin then edits one on-device field from the web admin page (the model label).
    expect(app.host.updateConfig({ llm: { onDevice: { model: "My label" } } } as never).ok).toBe(true);
    const after = JSON.parse(readFileSync(file, "utf8")) as { llm: { onDevice: Record<string, unknown> } };
    expect(after.llm.onDevice.modelPath).toBe("/models/b.gguf");
  });

  it("does not switch a model the launcher deactivated back on", async () => {
    const { app, dataDir } = await makeApp({ llm: { onDevice: { enabled: true, modelPath: "/models/a.gguf", model: "A" } } });
    const file = join(dataDir, "config.json");
    const current = JSON.parse(readFileSync(file, "utf8")) as { llm: { onDevice: Record<string, unknown> } };
    current.llm.onDevice = { ...current.llm.onDevice, enabled: false };
    writeFileSync(file, JSON.stringify(current));
    expect(app.host.updateConfig({ llm: { onDevice: { model: "My label" } } } as never).ok).toBe(true);
    const next = await restart(app, dataDir);
    expect((next.host.config() as { llm: { onDevice: { enabled: boolean } } }).llm.onDevice.enabled).toBe(false);
  });
});
