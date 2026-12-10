// A setting an admin saved is the setting the node runs after a restart, and after an Emergency Reset and a
// restart. Five shapes of config.json crossed with eight sequences of saves (profiles named and dropped,
// values cleared, the chat service moved, sync dropped, an on-device edit), on a node that keeps its database
// and on one whose database is new at every start (an ephemeral key), where config.json is the only place a
// save can outlive the database.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildApp, type AppOptions, type LoamApp } from "./app.js";
import { cleanups, makeApp, newSession, reopenApp, teardownApps, type InjectResponse } from "./test-support/app-harness.js";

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

  it("keeps a file-held token and key the operator wrote with stray spaces (the loader trims them)", async () => {
    const { app, dataDir } = await makeApp(
      {
        sync: { enabled: true, token: `  ${SYNC}  `, peers: [{ url: "http://192.0.2.1:3000" }] },
        llm: { openai: { enabled: true, baseUrl: "https://chat.example/v1", model: "m", apiKey: " sk-file " } },
      },
      ephemeral,
    );
    expect(app.host.updateConfig({ node: { name: "renamed" } } as never).ok).toBe(true);
    const before = plain(app.host.config());
    const next = await restart(app, dataDir, ephemeral);
    const after = next.host.config() as { sync: { enabled: boolean }; llm: { openai: { enabled: boolean; apiKeySet?: boolean } } };
    expect(plain(after)).toEqual(before);
    expect({ sync: after.sync.enabled, chat: after.llm.openai.enabled, key: after.llm.openai.apiKeySet }).toEqual({ sync: true, chat: true, key: true });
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

/**
 * A node that restarts serves what it served before.
 *
 * Reads come from in-memory mirrors and every change is written through to the database, so the two can part
 * company in one way only: a route that changes memory and forgets the disk (or the reverse). The other suites
 * check the routes one by one; this one does a wide set of ordinary things on one node (people, roles,
 * moderation, channels, rosters, messages, reactions, edits, deletes, files, reports, blocks, settings), asks
 * every read route as every person, restarts the node on the same folder, and asks again. Whatever differs
 * is state that changes at a restart.
 */

type Session = { cookie: string; userId: string };

/** One address per person, as on a real network, so the per-address request budget never answers for the node. */
const addresses = new Map<string, string>();

function addressOf(cookie: string): string {
  let address = addresses.get(cookie);
  if (!address) {
    address = `10.20.0.${addresses.size + 1}`;
    addresses.set(cookie, address);
  }
  return address;
}

function send(app: LoamApp, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, cookie: string, payload?: object): Promise<InjectResponse> {
  return app.server.inject({ method, url, headers: { cookie }, remoteAddress: addressOf(cookie), ...(payload ? { payload } : {}) });
}

/** Send a change that must be accepted: a refused one would quietly shrink what this test covers. */
async function change(app: LoamApp, method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, cookie: string, payload?: object): Promise<InjectResponse> {
  const response = await send(app, method, url, cookie, payload);
  expect(response.statusCode, `${method} ${url}: ${response.body.slice(0, 160)}`).toBeLessThan(300);
  return response;
}

async function post(app: LoamApp, cookie: string, payload: object): Promise<string> {
  return ((await change(app, "POST", "/api/messages", cookie, payload)).json() as { message: { id: string } }).message.id;
}

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Fields that are the node's clock or this boot's own, not stored state. */
const VOLATILE_KEYS = new Set(["serverTime", "transportPublicKey", "joinUrl"]);

function stable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stable);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !VOLATILE_KEYS.has(key))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stable(entry)]),
    );
  }
  return value;
}

describe("a restart", () => {
  it("serves every person what it served them before", async () => {
    const { app, dataDir } = await makeApp({
      killSwitch: { enabled: true },
      features: { enableLocationSharing: true },
      identity: { allowUserDisplayNameEdit: true, allowUserAvatarEdit: true, allowUserAvatarUpload: true },
    });
    const admin: Session = await newSession(app);
    const alice: Session = await newSession(app);
    const bob: Session = await newSession(app);
    const carol: Session = await newSession(app);
    const moderator: Session = await newSession(app);
    const greeter: Session = await newSession(app);
    const promoted: Session = await newSession(app);
    const banned: Session = await newSession(app);
    const shadowed: Session = await newSession(app);
    const timedOut: Session = await newSession(app);

    // People: roles, a second admin, moderation states, profile edits, an uploaded picture.
    await change(app, "PATCH", `/api/admin/users/${moderator.userId}/roles`, admin.cookie, { roles: ["moderator"] });
    await change(app, "PATCH", `/api/admin/users/${greeter.userId}/roles`, admin.cookie, { roles: ["greeter"] });
    await change(app, "POST", `/api/admin/users/${promoted.userId}/promote`, admin.cookie);
    await change(app, "PATCH", "/api/users/me", alice.cookie, { displayName: "Alice of the north gate" });
    await change(app, "PUT", "/api/users/me/avatar-image", bob.cookie, { mimeType: "image/png", data: TINY_PNG });
    await change(app, "PATCH", `/api/users/${carol.userId}`, admin.cookie, { displayName: "Carol, renamed by an admin" });
    await change(app, "PATCH", `/api/moderation/users/${shadowed.userId}`, moderator.cookie, { shadowBanned: true });
    await change(app, "PATCH", `/api/moderation/users/${timedOut.userId}`, moderator.cookie, { timeoutMs: 3_600_000 });

    // Channels: public and private, their settings, rosters, a join request, a hand-over, one deleted.
    const publicChannel = ((await change(app, "POST", "/api/channels", alice.cookie, { name: "Water point" })).json() as { id: string }).id;
    await change(app, "PATCH", `/api/channels/${publicChannel}`, alice.cookie, { description: "Where the tanker stops", pinned: true });
    await change(app, "PATCH", `/api/channels/${publicChannel}`, admin.cookie, { messageTtlMs: 86_400_000 });
    const privateChannel = ((await change(app, "POST", "/api/channels", alice.cookie, { name: "Night shift", visibility: "private" })).json() as { id: string }).id;
    await change(app, "POST", `/api/channels/${privateChannel}/members`, alice.cookie, { userId: bob.userId });
    await change(app, "POST", `/api/channels/${privateChannel}/members`, alice.cookie, { userId: carol.userId });
    await change(app, "DELETE", `/api/channels/${privateChannel}/members/${carol.userId}`, alice.cookie);
    await change(app, "PATCH", `/api/channels/${privateChannel}`, alice.cookie, { allowJoinRequests: true });
    await change(app, "POST", `/api/channels/${privateChannel}/join-requests`, carol.cookie);
    await change(app, "POST", `/api/channels/${privateChannel}/transfer`, alice.cookie, { userId: bob.userId });
    const archived = ((await change(app, "POST", "/api/channels", bob.cookie, { name: "Yesterday" })).json() as { id: string }).id;
    await post(app, bob.cookie, { type: "channelPost", channelId: archived, body: "kept for the record" });
    await change(app, "PATCH", `/api/channels/${archived}`, bob.cookie, { archived: true });
    const doomed = ((await change(app, "POST", "/api/channels", bob.cookie, { name: "Mistake" })).json() as { id: string }).id;
    await post(app, bob.cookie, { type: "channelPost", channelId: doomed, body: "goes with its channel" });
    await change(app, "DELETE", `/api/channels/${doomed}`, admin.cookie);

    // Messages: posts, replies, DMs, a file, a place, reactions on and off, an edit, deletes, a removal.
    const upload = (
      await change(app, "POST", "/api/attachments", alice.cookie, { mimeType: "text/plain", data: Buffer.from("rota").toString("base64"), name: "rota.txt" })
    ).json() as { id: string; mimeType: string };
    const root = await post(app, alice.cookie, { type: "channelPost", channelId: publicChannel, body: "tanker at nine", attachments: [upload] });
    const reply = await post(app, bob.cookie, { type: "channelReply", channelId: publicChannel, parentMessageId: root, body: "bring cans" });
    await post(app, carol.cookie, { type: "channelPost", channelId: "general", body: "meet here", location: { latitude: 51.5, longitude: -0.12, label: "north gate" } });
    await post(app, carol.cookie, { type: "reaction", targetMessageId: root, reaction: "👍", on: true });
    await post(app, bob.cookie, { type: "reaction", targetMessageId: root, reaction: "👍", on: true });
    await change(app, "POST", "/api/messages", bob.cookie, { type: "reaction", targetMessageId: root, reaction: "👍", on: false });
    await change(app, "PATCH", `/api/messages/${reply}`, bob.cookie, { body: "bring two cans" });
    const gone = await post(app, alice.cookie, { type: "channelPost", channelId: publicChannel, body: "posted by mistake" });
    await change(app, "DELETE", `/api/messages/${gone}`, alice.cookie);
    const removed = await post(app, carol.cookie, { type: "channelPost", channelId: "general", body: "something a moderator takes down" });
    await change(app, "POST", `/api/moderation/messages/${removed}/remove`, moderator.cookie, { reason: "off-topic" });
    await post(app, shadowed.cookie, { type: "channelPost", channelId: "general", body: "seen only by its author" });
    const dm = await post(app, alice.cookie, { type: "dm", recipientUserId: bob.userId, body: "can you cover tonight?" });
    await post(app, bob.cookie, { type: "dm", recipientUserId: alice.userId, body: "yes" });
    await post(app, bob.cookie, { type: "reaction", targetMessageId: dm, reaction: "👀", on: true });
    await post(app, bob.cookie, { type: "channelPost", channelId: privateChannel, body: "keys are with the porter" });

    // Reports, blocks, a ban, the approval queue, settings.
    await change(app, "POST", "/api/reports", carol.cookie, { targetType: "message", targetId: root, reason: "spam", note: "twice today" });
    const escalated = ((await change(app, "POST", "/api/reports", bob.cookie, { targetType: "user", targetId: carol.userId, reason: "harassment" })).json() as { id: string }).id;
    await change(app, "POST", `/api/moderation/reports/${escalated}/resolve`, moderator.cookie, { resolution: "escalated" });
    await change(app, "PUT", `/api/users/me/blocks/${carol.userId}`, alice.cookie);
    await change(app, "PUT", `/api/users/me/blocks/${bob.userId}`, carol.cookie);
    await change(app, "DELETE", `/api/users/me/blocks/${bob.userId}`, carol.cookie);
    await change(app, "PATCH", `/api/moderation/users/${banned.userId}`, admin.cookie, { banned: true });
    await change(app, "PATCH", "/api/admin/config", admin.cookie, {
      node: { name: "Camp three" },
      access: { joinPolicy: "approval" },
      retention: { messageTtlMs: 7 * 86_400_000 },
      features: { enableReactions: true, enableUserChannels: false },
    });
    const waiting: Session = await newSession(app);
    const approved: Session = await newSession(app);
    const denied: Session = await newSession(app);
    await change(app, "POST", `/api/access/users/${approved.userId}/approve`, greeter.cookie);
    await change(app, "POST", `/api/access/users/${denied.userId}/deny`, greeter.cookie);

    const people: Record<string, Session> = { admin, alice, bob, carol, moderator, greeter, promoted, banned, shadowed, timedOut, waiting, approved, denied };
    const reads = [
      "/api/config",
      "/api/users",
      "/api/channels",
      "/api/admin/channels",
      "/api/admin/config",
      "/api/admin/sync",
      "/api/dms",
      `/api/dms/${alice.userId}`,
      `/api/dms/${bob.userId}`,
      "/api/messages/general",
      "/api/messages/announcements",
      `/api/messages/${publicChannel}`,
      `/api/messages/${privateChannel}`,
      `/api/messages/${archived}`,
      `/api/messages/${doomed}`,
      `/api/channels/${privateChannel}/members`,
      `/api/channels/${privateChannel}/join-requests`,
      "/api/moderation/users",
      "/api/moderation/reports",
      "/api/access/pending",
      "/api/users/me/blocks",
      "/api/search?q=a&limit=100",
      "/api/search?q=cans",
    ];
    const snapshot = async (node: LoamApp): Promise<Record<string, unknown>> => {
      const seen: Record<string, unknown> = {};
      for (const [name, person] of Object.entries(people)) {
        for (const url of reads) {
          const response = await send(node, "GET", url, person.cookie);
          let body: unknown = response.body;
          try {
            body = stable(response.json());
          } catch {
            // Not JSON: compare the text.
          }
          seen[`${name} GET ${url}`] = { status: response.statusCode, body };
        }
      }
      return seen;
    };

    const before = await snapshot(app);
    expect(Object.entries(before).filter(([, answer]) => (answer as { status: number }).status === 429)).toEqual([]);
    // The reads above really cover content: a snapshot of refusals would compare equal for the wrong reason.
    expect((before[`alice GET /api/messages/${publicChannel}`] as { status: number }).status).toBe(200);
    expect(JSON.stringify(before[`bob GET /api/dms/${alice.userId}`])).toContain("can you cover tonight?");
    expect(JSON.stringify(before["moderator GET /api/moderation/reports"])).toContain("twice today");

    const restarted = await reopenApp(app, dataDir);
    const after = await snapshot(restarted);

    const differing = Object.keys(before).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    expect(differing.map((key) => `${key}\n  before: ${JSON.stringify(before[key]).slice(0, 400)}\n  after:  ${JSON.stringify(after[key]).slice(0, 400)}`)).toEqual([]);
  });
});
