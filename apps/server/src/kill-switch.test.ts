import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { LoamApp } from "./app.js";
import { openStore } from "./db.js";
import type { SocketSession } from "./types.js";
import {
  cleanups,
  makeApp,
  newSession,
  readJournalConfig,
  readJournalPhase,
  reopenApp,
  teardownApps,
} from "./test-support/app-harness.js";
import { lstatFailure, mkdirGate, openSyncFailure, resetFsFaults, rmGate, wipeMarkerWriteFailure } from "./test-support/fs-faults.js";

// `node:fs` fault-injection seams (inert unless a test arms one): see test-support/fs-faults.ts.
vi.mock("node:fs", async (importOriginal) =>
  (await import("./test-support/fs-faults.js")).faultyFs(await importOriginal()),
);
vi.mock("node:fs/promises", async (importOriginal) =>
  (await import("./test-support/fs-faults.js")).faultyFsPromises(await importOriginal()),
);
// Counts the panic route's scrypt checks, and can hold one's answer back until a test releases it (`holds`,
// taken one per check, in order); otherwise the real function.
const secretChecks = vi.hoisted(() => ({ count: 0, holds: [] as (Promise<void> | undefined)[] }));
vi.mock("./secrets.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./secrets.js")>();
  return {
    ...original,
    verifySecretAsync: async (candidate: string, stored: string) => {
      secretChecks.count += 1;
      const hold = secretChecks.holds.shift();
      const matches = await original.verifySecretAsync(candidate, stored);
      await hold;
      return matches;
    },
  };
});

// When `refuseOnNextOpen` is set, the next store opened refuses its first write of the `config` row, or its first
// checkpoint, as a disk that filled up again would; otherwise the real `openStore`.
const storeFaults = vi.hoisted(() => ({ refuseOnNextOpen: undefined as "config" | "checkpoint" | undefined }));
vi.mock("./db.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./db.js")>();
  return {
    ...original,
    openStore: (...args: Parameters<typeof original.openStore>) => {
      const store = original.openStore(...args);
      const refuse = storeFaults.refuseOnNextOpen;
      storeFaults.refuseOnNextOpen = undefined;
      let refused = false;
      /** Throws a full disk the first time `fault` is the one armed. */
      const fullDiskOnce = (fault: "config" | "checkpoint"): void => {
        if (refuse === fault && !refused) {
          refused = true;
          throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
        }
      };
      if (refuse) {
        const setConfigValue = store.setConfigValue.bind(store);
        const checkpoint = store.checkpoint.bind(store);
        store.setConfigValue = (key, value) => {
          if (key === "config") {
            fullDiskOnce("config");
          }
          setConfigValue(key, value);
        };
        store.checkpoint = () => {
          fullDiskOnce("checkpoint");
          checkpoint();
        };
      }
      return store;
    },
  };
});

afterEach(async () => {
  resetFsFaults();
  storeFaults.refuseOnNextOpen = undefined;
  await teardownApps();
});

describe("kill switch", () => {
  async function postKillSwitch(
    app: LoamApp,
    cookie: string,
    payload: Record<string, unknown> = { confirm: "wipe" },
  ) {
    return app.server.inject({ method: "POST", url: "/api/admin/kill-switch", headers: { cookie }, payload });
  }

  it("requires typed confirmation when requireConfirmation is on (the default)", async () => {
    const app = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);

    expect((await postKillSwitch(app, admin.cookie, {})).statusCode).toBe(400);
    expect((await postKillSwitch(app, admin.cookie, { confirm: "yes" })).statusCode).toBe(400);
    expect(app.store.loadSessions().length).toBeGreaterThan(0);
    expect((await postKillSwitch(app, admin.cookie, { confirm: "wipe" })).statusCode).toBe(200);
    expect(app.store.loadSessions()).toEqual([]);
  });

  it("fires without confirmation when requireConfirmation is off", async () => {
    const app = await makeApp({ killSwitch: { enabled: true, requireConfirmation: false } });
    const admin = await newSession(app);

    expect((await postKillSwitch(app, admin.cookie, {})).statusCode).toBe(200);
  });

  it("abandons an in-flight sync round when a kill switch fires mid-pull", async () => {
    // A controllable peer: it advertises one message, then HOLDS the /api/sync/messages response until
    // we release it — so we can fire the kill switch while node A is suspended awaiting that fetch.
    let sawMessagesRequest!: () => void;
    const messagesRequested = new Promise<void>((resolve) => (sawMessagesRequest = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const peerMessage = {
      id: "msg.peer-race",
      type: "channelPost",
      authorId: "user.peerauthor",
      channelId: "general",
      body: "from the peer",
      createdAt: 1,
    };
    const peerAuthor = {
      id: "user.peerauthor",
      displayName: "Peer Author",
      type: "human",
      isAdmin: false,
      createdAt: 1,
      ephemeral: true,
    };

    const peer = createServer((req, res) => {
      if (req.url === "/api/sync/digest") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ channels: [], messages: [{ id: peerMessage.id }] }));
        return;
      }
      if (req.url === "/api/sync/messages") {
        sawMessagesRequest();
        void gate.then(() => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ messages: [peerMessage], users: [peerAuthor] }));
        });
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) => peer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => peer.close(() => resolve())));
    const peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    const app = await makeApp({
      killSwitch: { enabled: true, requireConfirmation: false },
      sync: { enabled: true, peers: [{ url: peerUrl }] },
    });
    const admin = await newSession(app);

    // Kick off a sync round; it blocks awaiting the held /api/sync/messages response.
    const syncInFlight = app.server.inject({
      method: "POST",
      url: "/api/admin/sync/run",
      headers: { cookie: admin.cookie },
    });

    await messagesRequested; // A is now mid-pull, suspended on the peer's message payload
    try {
      expect((await postKillSwitch(app, admin.cookie, {})).statusCode).toBe(200); // wipe fires mid-round
    } finally {
      release(); // always release the held response, even if the assertion throws, so nothing hangs
    }
    await syncInFlight;

    // The peer's message (and author) were NOT written back onto the freshly wiped store.
    const stored = app.store.loadMessages();
    expect(stored.some((message) => message.id === peerMessage.id)).toBe(false);
    expect(app.store.loadUsers().some((user) => user.id === peerAuthor.id)).toBe(false);
  });

  it("rejects non-admins and admins on nodes where it is disabled", async () => {
    const disabled = await makeApp();
    const admin = await newSession(disabled);
    const visitor = await newSession(disabled);

    expect((await postKillSwitch(disabled, visitor.cookie)).statusCode).toBe(403);
    expect((await postKillSwitch(disabled, admin.cookie)).statusCode).toBe(403);
    expect(disabled.store.loadMessages().length).toBe(0);
  });

  it("wipes all data, invalidates sessions, clears avatars, and re-seeds defaults", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);

    const avatarsDir = join(dataDir, "avatars");
    mkdirSync(avatarsDir, { recursive: true });
    writeFileSync(join(avatarsDir, "avt_deadbeefdeadbeef.webp"), "fake");

    const post = await app.server.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: admin.cookie },
      payload: { type: "channelPost", channelId: "general", body: "to be wiped" },
    });
    expect(post.statusCode).toBe(201);

    const wipe = await postKillSwitch(app, admin.cookie);
    expect(wipe.statusCode).toBe(200);

    expect(app.store.loadMessages()).toEqual([]);
    expect(app.store.loadSessions()).toEqual([]);
    expect(app.store.loadUsers().every((user) => !user.isAdmin)).toBe(true);
    expect(app.store.loadChannels().map((channel) => channel.id).sort()).toEqual(["announcements", "general"]);
    expect(existsSync(join(avatarsDir, "avt_deadbeefdeadbeef.webp"))).toBe(false);

    const returning = await app.server.inject({
      method: "GET",
      url: "/api/config",
      headers: { cookie: admin.cookie },
    });
    const returningUser = (returning.json() as { currentUser: { id: string; isAdmin: boolean } }).currentUser;
    expect(returningUser.id).not.toBe(admin.userId);

    const fresh = await newSession(app);
    expect(fresh.isAdmin).toBe(false);
  });

  it.each([
    {
      name: "avatar",
      dir: "avatars",
      request: { method: "PUT" as const, url: "/api/users/me/avatar-image" },
    },
    {
      name: "attachment",
      dir: "attachments",
      request: { method: "POST" as const, url: "/api/attachments" },
    },
  ])("an $name upload that straddles a wipe restores nothing and leaves no file", async ({ dir, request }) => {
    const { app, dataDir } = await makeApp({
      killSwitch: { enabled: true },
      identity: { allowUserAvatarEdit: true, allowUserAvatarUpload: true },
    });
    const admin = await newSession(app);
    const targetDir = join(dataDir, dir);
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      mkdirGate.entered = resolve;
    });
    mkdirGate.promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    mkdirGate.path = targetDir;

    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).toString("base64");
    const upload = app.server
      .inject({ ...request, headers: { cookie: admin.cookie }, payload: { mimeType: "image/png", data: png } })
      .then((response) => response);
    await entered;

    expect((await postKillSwitch(app, admin.cookie)).statusCode).toBe(200);
    release();

    expect((await upload).statusCode).toBe(409);
    expect(app.store.loadUsers().some((user) => user.id === admin.userId)).toBe(false);
    expect(existsSync(targetDir) ? readdirSync(targetDir) : []).toEqual([]);
  });

  it("reports an incomplete wipe (503, clients told to purge, node locked) when the store throws partway, never a 500", async () => {
    const app = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    expect(
      (
        await app.server.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: admin.cookie },
          payload: { type: "channelPost", channelId: "general", body: "still here" },
        })
      ).statusCode,
    ).toBe(201);

    // A connected client, as the realtime layer sees it: it must be told to purge and then be closed.
    const sent: string[] = [];
    let closed = false;
    app.sockets.add({
      userId: admin.userId,
      socket: {
        readyState: 1,
        OPEN: 1,
        send: (payload: string) => {
          sent.push(payload);
        },
        close: () => {
          closed = true;
        },
      } as unknown as SocketSession["socket"],
    });

    // The plaintext wipe's one store call fails (a full disk, a locked file).
    app.store.wipeAll = () => {
      throw new Error("disk full");
    };

    const wipe = await postKillSwitch(app, admin.cookie);
    expect(wipe.statusCode).toBe(503);
    expect((wipe.json() as { error: string }).error).toMatch(/could not be completed/);

    expect(sent.map((payload) => (JSON.parse(payload) as { type: string }).type)).toContain("wipe");
    expect(closed).toBe(true);
    expect(app.sockets.size).toBe(0);

    // Locked down: nothing but the liveness probe answers, so the surviving rows are never served.
    expect((await app.server.inject({ method: "GET", url: "/api/config", headers: { cookie: admin.cookie } })).statusCode).toBe(503);
    expect((await app.server.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
  });

  it("journals a plaintext wipe before it starts, so a wipe the store refuses is finished by the next boot instead of the old messages being served", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    // An admin edit that lives only in the database's config row: the journal's snapshot must carry it across.
    expect(
      (
        await app.server.inject({
          method: "PATCH",
          url: "/api/admin/config",
          headers: { cookie: admin.cookie },
          payload: { retention: { messageTtlMs: 3_600_000 } },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.server.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: admin.cookie },
          payload: { type: "channelPost", channelId: "general", body: "MUST_NOT_OUTLIVE_THE_RESET" },
        })
      ).statusCode,
    ).toBe(201);
    const avatarsDir = join(dataDir, "avatars");
    mkdirSync(avatarsDir, { recursive: true });
    const avatar = join(avatarsDir, "avt_deadbeefdeadbeef.webp");
    writeFileSync(avatar, "fake");

    // The plaintext wipe's one store call fails, so this run deletes nothing.
    app.store.wipeAll = () => {
      throw new Error("disk full");
    };
    const wipe = await postKillSwitch(app, admin.cookie);
    expect(wipe.statusCode).toBe(503);
    expect((wipe.json() as { error: string }).error).toMatch(/restart it to finish the wipe/i);
    // A client that translates by code tells the admin a restart finishes it; the launcher reads `journaled`.
    expect(wipe.json()).toMatchObject({ code: "wipe_incomplete", journaled: true });

    // The intent and the config snapshot are on disk; the surviving rows are not served in the meantime.
    expect(readJournalPhase(dataDir)).toBe("delete-pending");
    expect(readJournalConfig(dataDir)?.retention).toMatchObject({ messageTtlMs: 3_600_000 });
    expect(app.store.loadMessages()).toHaveLength(1);
    expect(
      (await app.server.inject({ method: "GET", url: "/api/messages/general", headers: { cookie: admin.cookie } })).statusCode,
    ).toBe(503);

    // The restart finishes the wipe before it serves: database and media gone, journal cleared, config kept.
    const restarted = await reopenApp(app, dataDir);
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);
    expect(existsSync(avatar)).toBe(false);
    expect(restarted.store.loadMessages()).toEqual([]);
    const fresh = await newSession(restarted);
    expect(fresh.isAdmin).toBe(true);
    const served = (
      await restarted.server.inject({ method: "GET", url: "/api/messages/general", headers: { cookie: fresh.cookie } })
    ).json() as { body?: string }[];
    expect(served.map((message) => message.body)).not.toContain("MUST_NOT_OUTLIVE_THE_RESET");
    const config = (
      await restarted.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: fresh.cookie } })
    ).json() as { killSwitch: { enabled: boolean }; retention: { messageTtlMs?: number } };
    expect(config.killSwitch.enabled).toBe(true);
    expect(config.retention.messageTtlMs).toBe(3_600_000);
  });

  it("clears the wipe journal once an in-process wipe completes, and a restart serves the fresh node", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    expect(
      (
        await app.server.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: admin.cookie },
          payload: { type: "channelPost", channelId: "general", body: "gone after the reset" },
        })
      ).statusCode,
    ).toBe(201);

    expect((await postKillSwitch(app, admin.cookie)).statusCode).toBe(200);
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);

    const restarted = await reopenApp(app, dataDir);
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);
    const fresh = await newSession(restarted);
    expect(fresh.isAdmin).toBe(true);
    expect(
      (await restarted.server.inject({ method: "GET", url: "/api/messages/general", headers: { cookie: fresh.cookie } })).json(),
    ).toEqual([]);
    const config = (
      await restarted.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: fresh.cookie } })
    ).json() as { killSwitch: { enabled: boolean } };
    expect(config.killSwitch.enabled).toBe(true);
  });

  it("puts a plaintext wipe's deletion into loam.db itself before it clears the journal, so a power cut cannot roll it back", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    expect(
      (
        await app.server.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: admin.cookie },
          payload: { type: "channelPost", channelId: "general", body: "ROLLED_BACK_BY_A_POWER_CUT" },
        })
      ).statusCode,
    ).toBe(201);
    // SQLite folds the WAL into loam.db on its own (every 1000 pages, and on a clean close), so on a node that
    // has run for a while the message is in the main file. Fold it now to stand in for that.
    app.store.checkpoint();

    const copyDir = mkdtempSync(join(tmpdir(), "loam-wipe-copy-"));
    cleanups.push(() => rmSync(copyDir, { recursive: true, force: true }));
    /** What a power cut leaves behind: `loam.db` alone, everything only in the unsynced `-wal` lost. */
    function bodiesInMainFileAlone(name: string): string[] {
      const copy = join(copyDir, name);
      copyFileSync(join(dataDir, "loam.db"), copy);
      const store = openStore(copy);
      try {
        return store.loadMessages().map((message) => ("body" in message ? message.body : ""));
      } finally {
        store.close();
      }
    }
    expect(bodiesInMainFileAlone("before.db")).toContain("ROLLED_BACK_BY_A_POWER_CUT");

    const wipe = await postKillSwitch(app, admin.cookie);
    expect(wipe.statusCode).toBe(200);
    // The journal, the deletion's only recovery record, is gone; the main file alone must not hold the old row.
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);
    expect(bodiesInMainFileAlone("after.db")).not.toContain("ROLLED_BACK_BY_A_POWER_CUT");
  });

  // A node set up only by config.json has no stored config, so the file is what it reads at every start. The
  // reset stored the whole running config to keep sync paused, and from then on edits to the file (a new
  // panic token after the old one was used, a stricter join policy) were ignored without a word.
  it("keeps reading config.json after a reset on a node that never saved its settings", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true }, node: { name: "Before the reset" } });
    const admin = await newSession(app);
    expect(app.store.getConfigValue("config")).toBeUndefined();

    const reset = await app.server.inject({
      method: "POST",
      url: "/api/admin/kill-switch",
      headers: { cookie: admin.cookie },
      payload: { confirm: "wipe" },
    });
    expect(reset.statusCode).toBe(200);
    // Sync was off, so there is nothing to keep paused and nothing is stored.
    expect(app.store.getConfigValue("config")).toBeUndefined();

    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({ killSwitch: { enabled: true }, node: { name: "Renamed in config.json" }, access: { joinPolicy: "approval" } }),
    );
    const next = await reopenApp(app, dataDir);
    const bootstrap = (await next.server.inject({ method: "GET", url: "/api/bootstrap" })).json() as {
      networkConfig: { nodeName: string; joinPolicy: string };
    };
    expect(bootstrap.networkConfig.nodeName).toBe("Renamed in config.json");
    expect(bootstrap.networkConfig.joinPolicy).toBe("approval");
  });

  it("stores only the sync pause after a reset on such a node, so sync stays off and the file still rules the rest", async () => {
    const fileConfig = {
      killSwitch: { enabled: true },
      node: { name: "Before the reset" },
      sync: { enabled: true, peers: [{ url: "http://192.0.2.10:3000" }] },
    };
    const { app, dataDir } = await makeApp(fileConfig);
    const admin = await newSession(app);
    expect(app.store.getConfigValue("config")).toBeUndefined();

    const reset = await app.server.inject({
      method: "POST",
      url: "/api/admin/kill-switch",
      headers: { cookie: admin.cookie },
      payload: { confirm: "wipe" },
    });
    expect(reset.statusCode).toBe(200);
    expect(JSON.parse(app.store.getConfigValue("config") ?? "null")).toEqual({ sync: { enabled: false } });

    // A second reset finds that small row. It must not swap it for the whole running config.
    expect((await app.emergencyReset()).complete).toBe(true);
    expect(JSON.parse(app.store.getConfigValue("config") ?? "null")).toEqual({ sync: { enabled: false } });

    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ ...fileConfig, node: { name: "Renamed in config.json" } }));
    const next = await reopenApp(app, dataDir);
    const bootstrap = (await next.server.inject({ method: "GET", url: "/api/bootstrap" })).json() as {
      networkConfig: { nodeName: string };
    };
    expect(bootstrap.networkConfig.nodeName).toBe("Renamed in config.json");
    const nextAdmin = await newSession(next);
    const stored = (
      await next.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: nextAdmin.cookie } })
    ).json() as { sync: { enabled: boolean; peers: unknown[] } };
    expect(stored.sync.enabled).toBe(false);
    expect(stored.sync.peers).toHaveLength(1);
  });

  it("stores the sync pause when the first attempt at a reset failed part-way and the second went through", async () => {
    const { app } = await makeApp({
      killSwitch: { enabled: true },
      sync: { enabled: true, peers: [{ url: "http://192.0.2.10:3000" }] },
    });
    const wipeAll = app.store.wipeAll.bind(app.store);
    let failedOnce = false;
    app.store.wipeAll = () => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error("disk full");
      }
      wipeAll();
    };

    // The first attempt turned sync off in memory and stopped before the database. The second finds sync
    // already off, and still has that pause to store.
    expect((await app.emergencyReset()).complete).toBe(false);
    expect((await app.emergencyReset()).complete).toBe(true);
    expect(JSON.parse(app.store.getConfigValue("config") ?? "null")).toEqual({ sync: { enabled: false } });
  });

  it("turns sync off in the settings an admin saved and changes nothing else in them", async () => {
    const { app } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    const saved = await app.server.inject({
      method: "PATCH",
      url: "/api/admin/config",
      headers: { cookie: admin.cookie },
      payload: { node: { name: "Saved by an admin" }, sync: { enabled: true, peers: [{ url: "http://192.0.2.10:3000" }] } },
    });
    expect(saved.statusCode).toBe(200);
    const before = JSON.parse(app.store.getConfigValue("config") ?? "null") as { sync: { enabled: boolean } };
    expect(before.sync.enabled).toBe(true);

    expect((await app.emergencyReset()).complete).toBe(true);

    const after = JSON.parse(app.store.getConfigValue("config") ?? "null") as { sync: { enabled: boolean } };
    expect(after).toEqual({ ...before, sync: { ...before.sync, enabled: false } });
  });

  it("leaves no pre-reset host key in the checkpointed plaintext file, so a power cut after the reset cannot bring the old join QR back", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    /** The host key the node advertises right now. */
    async function advertisedKey(): Promise<unknown> {
      const bootstrap = (await app.server.inject({ method: "GET", url: "/api/bootstrap" })).json() as {
        networkConfig: { transportPublicKey?: unknown };
      };
      return bootstrap.networkConfig.transportPublicKey;
    }
    const before = await advertisedKey();
    expect(typeof before).toBe("string");
    // The stored key reaches loam.db itself, as it does on a node that has run for a while.
    app.store.checkpoint();

    // Copy loam.db alone the moment the reset's checkpoint returns: that is what a power cut leaves once the
    // reset is done, since every later write (the key rotation among them) sits in the unsynced WAL.
    const copy = join(mkdtempSync(join(tmpdir(), "loam-wipe-key-")), "after-checkpoint.db");
    cleanups.push(() => rmSync(join(copy, ".."), { recursive: true, force: true }));
    const store = app.store;
    const checkpoint = store.checkpoint.bind(store);
    vi.spyOn(store, "checkpoint").mockImplementation(() => {
      checkpoint();
      copyFileSync(join(dataDir, "loam.db"), copy);
    });

    expect((await postKillSwitch(app, admin.cookie)).statusCode).toBe(200);
    expect(existsSync(copy)).toBe(true);
    const survivor = openStore(copy);
    try {
      expect(survivor.getConfigValue("transportIdentity")).toBeUndefined();
    } finally {
      survivor.close();
    }
    const after = await advertisedKey();
    expect(typeof after).toBe("string");
    expect(after).not.toBe(before);
  });

  it("stays locked with its journal on disk when the plaintext wipe cannot be made durable", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    expect(
      (
        await app.server.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: admin.cookie },
          payload: { type: "channelPost", channelId: "general", body: "kept until the restart" },
        })
      ).statusCode,
    ).toBe(201);

    // Another connection pins the WAL, so the checkpoint after `wipeAll()` comes back busy.
    app.store.checkpoint = () => {
      throw new Error("wal_checkpoint(TRUNCATE) did not fully fold and truncate the WAL (busy=1)");
    };
    const wipe = await postKillSwitch(app, admin.cookie);
    expect(wipe.statusCode).toBe(503);
    expect(wipe.json()).toMatchObject({ code: "wipe_incomplete", journaled: true });
    // The journal is not cleared, so the next boot deletes the database files before it serves anything.
    expect(readJournalPhase(dataDir)).toBe("delete-pending");
    expect((await app.server.inject({ method: "GET", url: "/api/config", headers: { cookie: admin.cookie } })).statusCode).toBe(503);

    const restarted = await reopenApp(app, dataDir);
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);
    expect(restarted.store.loadMessages()).toEqual([]);
  });

  it("finishes a reset it can neither record nor run row by row (a full disk) by deleting the database files", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    // An admin edit that lives only in the database's config row: it must come through the file deletion.
    expect(
      (
        await app.server.inject({
          method: "PATCH",
          url: "/api/admin/config",
          headers: { cookie: admin.cookie },
          payload: { retention: { messageTtlMs: 3_600_000 } },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.server.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: admin.cookie },
          payload: { type: "channelPost", channelId: "general", body: "MUST_NOT_OUTLIVE_A_FULL_DISK" },
        })
      ).statusCode,
    ).toBe(201);

    // A full disk: no room for the journal file, and none in the write-ahead log for deleting rows.
    wipeMarkerWriteFailure.armed = true;
    app.store.wipeAll = () => {
      throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    };
    const wipe = await postKillSwitch(app, admin.cookie);
    expect(wipe.statusCode).toBe(200);
    wipeMarkerWriteFailure.armed = false;

    // Done in this process: a fresh database, serving again, with nothing of the old network in it.
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);
    expect(app.store.loadMessages()).toEqual([]);
    const fresh = await newSession(app);
    expect(fresh.isAdmin).toBe(true);
    const settings = () =>
      app.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: fresh.cookie } }).then(
        (response) => response.json() as { killSwitch: { enabled: boolean }; retention: { messageTtlMs?: number } },
      );
    expect(await settings()).toMatchObject({ killSwitch: { enabled: true }, retention: { messageTtlMs: 3_600_000 } });

    // And a restart brings nothing back, and keeps the settings.
    const restarted = await reopenApp(app, dataDir);
    expect(restarted.store.loadMessages()).toEqual([]);
    expect(JSON.stringify(restarted.store.loadUsers())).not.toContain(admin.userId);
    const kept = (
      await restarted.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: fresh.cookie } })
    ).json() as { killSwitch: { enabled: boolean }; retention: { messageTtlMs?: number } };
    expect(kept).toMatchObject({ killSwitch: { enabled: true }, retention: { messageTtlMs: 3_600_000 } });
  });

  /** A node with an admin-saved retention time (in the database's config row only) and one message. */
  async function nodeWithSavedSetting() {
    const made = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(made.app);
    expect(
      (
        await made.app.server.inject({
          method: "PATCH",
          url: "/api/admin/config",
          headers: { cookie: admin.cookie },
          payload: { retention: { messageTtlMs: 3_600_000 } },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await made.app.server.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: admin.cookie },
          payload: { type: "channelPost", channelId: "general", body: "MUST_NOT_OUTLIVE_A_FULL_DISK" },
        })
      ).statusCode,
    ).toBe(201);
    return { ...made, admin };
  }

  /** The row wipe hits a full disk; once it has, `afterDeletion` sets up what the disk allows next. */
  function failRowWipe(app: LoamApp, afterDeletion: () => void): void {
    app.store.wipeAll = () => {
      afterDeletion();
      throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    };
  }

  /** `run`'s result and the incomplete-reset notices the node reported to its host while it ran. */
  async function withNotices<T>(run: () => Promise<T>): Promise<{ result: T; notices: string[] }> {
    const notices: string[] = [];
    const host = globalThis as { __loamReportBootError?: (message: string, code: string) => void };
    host.__loamReportBootError = (message) => notices.push(message);
    try {
      return { result: await run(), notices };
    } finally {
      delete host.__loamReportBootError;
    }
  }

  /** The retention time a freshly opened node runs with. */
  async function retentionAfterRestart(restarted: LoamApp): Promise<number | undefined> {
    const admin = await newSession(restarted);
    expect(admin.isAdmin).toBe(true);
    const settings = (
      await restarted.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: admin.cookie } })
    ).json() as { retention: { messageTtlMs?: number } };
    return settings.retention.messageTtlMs;
  }

  it("records the reset once deleting the files gave room back, so a fresh database that can't take the settings loses nothing", async () => {
    const { app, dataDir, admin } = await nodeWithSavedSetting();

    wipeMarkerWriteFailure.armed = true;
    // Deleting the database files frees room: the journal fits now, but the disk fills again before the new
    // database takes the settings.
    failRowWipe(app, () => {
      wipeMarkerWriteFailure.armed = false;
      storeFaults.refuseOnNextOpen = "config";
    });
    const { result: wipe, notices } = await withNotices(() => postKillSwitch(app, admin.cookie));
    expect(wipe.statusCode).toBe(503);
    expect(wipe.json()).toMatchObject({ code: "wipe_incomplete", journaled: true });
    expect(notices).toEqual([expect.stringMatching(/old database files are deleted.*restart it to finish the wipe/)]);
    expect(readJournalPhase(dataDir)).toBe("delete-pending");

    // The restart finishes the reset from the journal and keeps the saved setting.
    const restarted = await reopenApp(app, dataDir);
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);
    expect(restarted.store.loadMessages()).toEqual([]);
    expect(await retentionAfterRestart(restarted)).toBe(3_600_000);
  });

  it("keeps the saved settings in memory when the reset can be recorded nowhere, and a second reset stores them", async () => {
    const { app, dataDir, admin } = await nodeWithSavedSetting();

    // The disk stays full for the journal through both attempts.
    wipeMarkerWriteFailure.armed = true;
    failRowWipe(app, () => {
      storeFaults.refuseOnNextOpen = "config";
    });
    const { result: wipe, notices } = await withNotices(() => postKillSwitch(app, admin.cookie));
    expect(wipe.statusCode).toBe(503);
    expect(wipe.json()).toMatchObject({ code: "wipe_unrecorded", journaled: false });
    expect(notices).toEqual([expect.stringMatching(/old database files are deleted.*held in memory only/)]);

    // The host's own Emergency Reset runs in this process; the new database takes the settings this time.
    expect((await app.emergencyReset()).complete).toBe(true);
    wipeMarkerWriteFailure.armed = false;
    expect(app.store.loadMessages()).toEqual([]);

    const restarted = await reopenApp(app, dataDir);
    expect(restarted.store.loadMessages()).toEqual([]);
    expect(await retentionAfterRestart(restarted)).toBe(3_600_000);
  });

  for (const syncOn of [true, false]) {
    it(`leaves a node with no saved settings ${
      syncOn ? "with only the sync pause stored" : "with nothing stored"
    } through the same failure and a second reset`, async () => {
      const { app } = await makeApp({
        killSwitch: { enabled: true },
        ...(syncOn ? { sync: { enabled: true, peers: [{ url: "http://192.0.2.10:3000" }] } } : {}),
      });
      expect(app.store.getConfigValue("config")).toBeUndefined();

      wipeMarkerWriteFailure.armed = true;
      // With no row to put back, the new database's first checkpoint is what the full disk refuses.
      failRowWipe(app, () => {
        storeFaults.refuseOnNextOpen = syncOn ? "config" : "checkpoint";
      });
      const { result: first, notices } = await withNotices(() => app.emergencyReset());
      expect(first.complete).toBe(false);
      // Only a node with something stored is told its settings are at risk.
      expect(notices).toEqual([
        expect.stringMatching(syncOn ? /held in memory only/ : /restart it to start on a new database/),
      ]);
      expect((await app.emergencyReset()).complete).toBe(true);
      wipeMarkerWriteFailure.armed = false;
      const row = app.store.getConfigValue("config");
      if (syncOn) {
        expect(JSON.parse(row ?? "null")).toEqual({ sync: { enabled: false } });
      } else {
        expect(row).toBeUndefined();
      }
    });
  }

  // The journal lands on disk but the folder sync after it fails, so the write reports not durable. The
  // reset still clears it once done: a journal left behind would make the next start delete the new database.
  for (const storeFails of [false, true]) {
    it.skipIf(process.platform === "win32")(
      `clears a journal it wrote but couldn't prove durable, so a restart keeps what was said after the reset${
        storeFails ? " (the file deletion fallback)" : ""
      }`,
      async () => {
        const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
        const admin = await newSession(app);
        expect(
          (
            await app.server.inject({
              method: "POST",
              url: "/api/messages",
              headers: { cookie: admin.cookie },
              payload: { type: "channelPost", channelId: "general", body: "said before the reset" },
            })
          ).statusCode,
        ).toBe(201);

        // The first folder sync in the reset is the journal write's (sync is off, so no sync note is written).
        openSyncFailure.path = dataDir;
        openSyncFailure.failOnCall = 1;
        const wipeAll = app.store.wipeAll.bind(app.store);
        let journalOnDiskAtWipe: boolean | undefined;
        let folderSyncsAtWipe: number | undefined;
        app.store.wipeAll = () => {
          journalOnDiskAtWipe = existsSync(join(dataDir, ".loam-wipe-phase"));
          folderSyncsAtWipe = openSyncFailure.count;
          if (storeFails) {
            throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
          }
          wipeAll();
        };
        const wipe = await postKillSwitch(app, admin.cookie);
        expect(wipe.statusCode).toBe(200);
        expect(journalOnDiskAtWipe).toBe(true);
        expect(folderSyncsAtWipe).toBe(1);
        expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);

        const after = await newSession(app);
        expect(
          (
            await app.server.inject({
              method: "POST",
              url: "/api/messages",
              headers: { cookie: after.cookie },
              payload: { type: "channelPost", channelId: "general", body: "said after the reset" },
            })
          ).statusCode,
        ).toBe(201);

        const restarted = await reopenApp(app, dataDir);
        expect(restarted.store.loadMessages().map((message) => ("body" in message ? message.body : undefined))).toEqual([
          "said after the reset",
        ]);
      },
    );
  }

  it.skipIf(process.platform === "win32")(
    "does not call a full-disk reset done when the file deletion can't be made durable",
    async () => {
      const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
      const admin = await newSession(app);

      wipeMarkerWriteFailure.armed = true;
      app.store.wipeAll = () => {
        throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
      };
      // The folder can't be synced after the unlinks: with no journal to finish the wipe at the next start, a
      // power cut could bring the old database back, so the reset must not report success.
      openSyncFailure.path = dataDir;
      const wipe = await postKillSwitch(app, admin.cookie);
      expect(wipe.statusCode).toBe(503);
      expect(wipe.json()).toMatchObject({ code: "wipe_unrecorded", journaled: false });
      expect((await app.server.inject({ method: "GET", url: "/api/config", headers: { cookie: admin.cookie } })).statusCode).toBe(503);
    },
  );

  it("answers wipe_unrecorded with journaled false when the wipe could be neither recorded nor carried out, so no client promises a restart will finish it", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);

    wipeMarkerWriteFailure.armed = true;
    app.store.wipeAll = () => {
      throw new Error("disk full");
    };
    // Nor can the database file be proven gone, so deleting the files instead stops too.
    lstatFailure.path = join(dataDir, "loam.db");
    const wipe = await postKillSwitch(app, admin.cookie);
    expect(wipe.statusCode).toBe(503);
    expect(wipe.json()).toMatchObject({
      error: expect.stringMatching(/fire the Emergency Reset again/),
      code: "wipe_unrecorded",
      journaled: false,
    });
    expect(existsSync(join(dataDir, ".loam-wipe-phase"))).toBe(false);
  });

  it("turns sync off (keeping the peers) so the next round can't hand the wiped posts back, and says so until sync is on again", async () => {
    // A linked network that pulled this node's public post before the reset: it offers it straight back.
    let peerRequests = 0;
    let offered: { message: Record<string, unknown>; author: Record<string, unknown> } | undefined;
    const peer = createServer((req, res) => {
      peerRequests += 1;
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/sync/digest") {
        res.end(JSON.stringify({ channels: [], messages: offered ? [{ id: offered.message.id }] : [] }));
        return;
      }
      if (req.url === "/api/sync/messages") {
        res.end(JSON.stringify(offered ? { messages: [offered.message], users: [offered.author] } : { messages: [], users: [] }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) => peer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => peer.close(() => resolve())));
    const peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    const { app, dataDir } = await makeApp({
      killSwitch: { enabled: true },
      sync: { enabled: true, peers: [{ url: peerUrl, label: "Other network" }], token: "a-shared-sync-token-0123456789" },
    });
    const admin = await newSession(app);
    const posted = await app.server.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: admin.cookie },
      payload: { type: "channelPost", channelId: "general", body: "said before the reset" },
    });
    expect(posted.statusCode).toBe(201);
    const author = app.store.loadUsers().find((user) => user.id === admin.userId)!;
    offered = { message: posted.json() as Record<string, unknown>, author };

    expect((await postKillSwitch(app, admin.cookie)).statusCode).toBe(200);
    const requestsAtReset = peerRequests;

    const nextAdmin = await newSession(app);
    const config = (
      await app.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: nextAdmin.cookie } })
    ).json() as { sync: { enabled: boolean; peers: { url: string }[]; token?: string } };
    expect(config.sync.enabled).toBe(false);
    expect(config.sync.peers.map((entry) => entry.url)).toEqual([peerUrl]);
    expect(config.sync.token).toBe("a-shared-sync-token-0123456789");
    const report = (await app.server.inject({ method: "GET", url: "/api/admin/sync", headers: { cookie: nextAdmin.cookie } })).json() as {
      pausedByReset?: { at: number; tokenDropped: boolean };
    };
    expect(report.pausedByReset).toEqual({ at: expect.any(Number), tokenDropped: false });

    // No round runs: the post and its author stay gone, and the peer is never asked.
    const run = await app.server.inject({ method: "POST", url: "/api/admin/sync/run", headers: { cookie: nextAdmin.cookie } });
    expect(run.statusCode).toBe(400);
    expect(peerRequests).toBe(requestsAtReset);
    expect(app.store.loadMessages().some((message) => message.id === offered!.message.id)).toBe(false);
    expect(app.store.loadUsers().some((user) => user.id === admin.userId)).toBe(false);

    // The pause survives a restart, and the boot says why sync is off.
    const restarted = await reopenApp(app, dataDir);
    const afterRestart = (await restarted.server.inject({ method: "GET", url: "/api/admin/sync", headers: { cookie: nextAdmin.cookie } })).json() as {
      enabled: boolean;
      pausedByReset?: unknown;
    };
    expect(afterRestart.enabled).toBe(false);
    expect(afterRestart.pausedByReset).toBeDefined();

    // Turning sync on again is the admin's call, and ends the notice.
    const enabled = await restarted.server.inject({
      method: "PATCH",
      url: "/api/admin/config",
      headers: { cookie: nextAdmin.cookie },
      payload: { sync: { enabled: true } },
    });
    expect(enabled.statusCode).toBe(200);
    expect(existsSync(join(dataDir, ".loam-sync-off-after-reset"))).toBe(false);
  });

  it("keeps the kill switch enabled after a wipe so it can fire again", async () => {
    const app = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    expect((await postKillSwitch(app, admin.cookie)).statusCode).toBe(200);

    const nextAdmin = await newSession(app);
    expect(nextAdmin.isAdmin).toBe(true);
    expect((await postKillSwitch(app, nextAdmin.cookie)).statusCode).toBe(200);
  });
});

describe("a request admitted before a reset cannot write after it", () => {
  /**
   * Open a raw connection and send a JSON request's headers only, then wait until the server has taken them
   * in (its `onRequest` hooks run as soon as the headers arrive, before any body). `sendBody` sends the rest;
   * `status` resolves with the response's status code.
   */
  async function sendHeadersOnly(
    app: LoamApp,
    baseUrl: string,
    method: string,
    path: string,
    cookie: string,
    payload: unknown,
  ): Promise<{ sendBody(): void; status: Promise<number> }> {
    const { port } = new URL(baseUrl);
    const body = JSON.stringify(payload);
    const socket = createConnection({ host: "127.0.0.1", port: Number(port) });
    cleanups.push(() => {
      socket.destroy();
    });
    let received = "";
    const status = new Promise<number>((resolve, reject) => {
      socket.on("data", (chunk) => {
        received += chunk.toString("utf8");
        const match = /^HTTP\/1\.1 (\d{3})/.exec(received);
        if (match) {
          resolve(Number(match[1]));
        }
      });
      socket.on("error", reject);
      socket.on("close", () => reject(new Error(`connection closed without a status line: ${received}`)));
    });
    const headersIn = new Promise<void>((resolve) => app.server.server.once("request", () => resolve()));
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(
      `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`,
    );
    await headersIn;
    // Let the async onRequest hooks finish with the headers before anything else happens.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { sendBody: () => socket.write(body), status };
  }

  /**
   * Start a reset and hold it at its first await (the media delete), with the 503 gate up, so the body of a
   * request admitted before it can arrive while it is under way. Returns the release and the reset's reply.
   */
  async function startHeldReset(app: LoamApp, adminCookie: string): Promise<{ release(): void; done: Promise<number> }> {
    let release!: () => void;
    rmGate.promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      rmGate.entered = resolve;
    });
    const done = app.server
      .inject({ method: "POST", url: "/api/admin/kill-switch", headers: { cookie: adminCookie }, payload: { confirm: "wipe" } })
      .then((response) => response.statusCode);
    await entered;
    return {
      release: () => {
        rmGate.promise = undefined;
        release();
      },
      done,
    };
  }

  const stores = [
    { name: "a plaintext store", opts: {} },
    { name: "an ephemeral encrypted store", opts: { ephemeralDbKey: true, dbEncryptionMode: "ephemeral" as const } },
  ];

  for (const { name, opts } of stores) {
    it(`refuses a message whose body arrives during the reset, and stores nothing, on ${name}`, async () => {
      const { app } = await makeApp({ killSwitch: { enabled: true } }, opts);
      const admin = await newSession(app);
      const member = await newSession(app);
      const baseUrl = await app.server.listen({ port: 0, host: "127.0.0.1" });

      const split = await sendHeadersOnly(app, baseUrl, "POST", "/api/messages", member.cookie, {
        type: "channelPost",
        channelId: "general",
        body: "WRITTEN_ACROSS_THE_RESET",
      });
      const reset = await startHeldReset(app, admin.cookie);
      split.sendBody();
      const status = await split.status;
      reset.release();
      expect(await reset.done).toBe(200);

      expect(status).toBe(503);
      const bodies = app.store.loadMessages().map((message) => ("body" in message ? message.body : ""));
      expect(bodies).not.toContain("WRITTEN_ACROSS_THE_RESET");
      const stranger = await newSession(app);
      const visible = await app.server.inject({ method: "GET", url: "/api/messages/general", headers: { cookie: stranger.cookie } });
      expect(visible.body).not.toContain("WRITTEN_ACROSS_THE_RESET");
    });

    it(`refuses a profile edit whose body arrives during the reset, and brings back no pre-reset user, on ${name}`, async () => {
      const { app } = await makeApp({ killSwitch: { enabled: true }, identity: { allowUserDisplayNameEdit: true } }, opts);
      const admin = await newSession(app);
      const member = await newSession(app);
      const baseUrl = await app.server.listen({ port: 0, host: "127.0.0.1" });

      const split = await sendHeadersOnly(app, baseUrl, "PATCH", "/api/users/me", member.cookie, {
        displayName: "Back From Before",
      });
      const reset = await startHeldReset(app, admin.cookie);
      split.sendBody();
      const status = await split.status;
      reset.release();
      expect(await reset.done).toBe(200);

      expect(status).toBe(503);
      const users = app.store.loadUsers();
      expect(users.map((user) => user.id)).not.toContain(member.userId);
      expect(users.map((user) => user.displayName)).not.toContain("Back From Before");
    });
  }

  it("refuses a message whose body arrives after the reset has finished, since it was admitted before it", async () => {
    const { app } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    const member = await newSession(app);
    const baseUrl = await app.server.listen({ port: 0, host: "127.0.0.1" });

    const split = await sendHeadersOnly(app, baseUrl, "POST", "/api/messages", member.cookie, {
      type: "channelPost",
      channelId: "general",
      body: "WRITTEN_AFTER_THE_RESET",
    });
    expect((await app.server.inject({ method: "POST", url: "/api/admin/kill-switch", headers: { cookie: admin.cookie }, payload: { confirm: "wipe" } })).statusCode).toBe(200);
    split.sendBody();

    expect(await split.status).toBe(503);
    const bodies = app.store.loadMessages().map((message) => ("body" in message ? message.body : ""));
    expect(bodies).not.toContain("WRITTEN_AFTER_THE_RESET");
  });
});

describe("emergency reset from the host device", () => {
  it("wipes the node through the in-process hook, even with the remote kill switch disabled", async () => {
    const app = await makeApp({ killSwitch: { enabled: false } });
    const admin = await newSession(app);
    await app.server.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: admin.cookie },
      payload: { type: "channelPost", channelId: "general", body: "on the phone" },
    });
    expect(app.store.loadMessages().length).toBe(1);

    // The remote route stays refused while the switch is off...
    const remote = await app.server.inject({
      method: "POST",
      url: "/api/admin/kill-switch",
      headers: { cookie: admin.cookie },
      payload: { confirm: "wipe" },
    });
    expect(remote.statusCode).toBe(403);
    expect(app.store.loadMessages().length).toBe(1);

    // ...but the phone's owner can always wipe it from the host menu.
    expect(await app.emergencyReset()).toEqual({ complete: true, keyClearRequested: false, journaled: false });
    expect(app.store.loadMessages()).toEqual([]);
  });

  it("leaves nothing in a plaintext database file that an older build deleted without secure_delete", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    const needle = "PRE_UPGRADE_NEEDLE_41c9";
    for (let index = 0; index < 40; index += 1) {
      const posted = await app.server.inject({
        method: "POST",
        url: "/api/messages",
        headers: { cookie: admin.cookie },
        payload: { type: "channelPost", channelId: "general", body: `${needle} ${index} ${"x".repeat(200)}` },
      });
      expect(posted.statusCode).toBe(201);
    }
    await app.close();

    // An older build deletes those rows with secure_delete off (SQLite's default), leaving their text in
    // freed pages and cell space.
    const dbPath = join(dataDir, "loam.db");
    const { DatabaseSync } = await import("node:sqlite");
    const older = new DatabaseSync(dbPath);
    older.exec("PRAGMA secure_delete = OFF");
    older.exec("DELETE FROM messages");
    older.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    older.close();
    expect(readFileSync(dbPath).includes(needle)).toBe(true);

    // This build opens it and runs the plaintext Emergency Reset.
    const upgraded = await reopenApp(app, dataDir);
    expect((await upgraded.emergencyReset()).complete).toBe(true);
    const leftovers = [dbPath, `${dbPath}-wal`].filter((file) => existsSync(file) && readFileSync(file).includes(needle));
    expect(leftovers).toEqual([]);
  });

  it("tells the launcher, and the terminal UI, whether a restart finishes an incomplete wipe", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: false } });
    app.store.wipeAll = () => {
      throw new Error("disk full");
    };

    // The journal could not be written and the database file can't be proven gone, so the reset has to be
    // run again after the restart.
    wipeMarkerWriteFailure.armed = true;
    lstatFailure.path = join(dataDir, "loam.db");
    expect(await app.emergencyReset()).toEqual({ complete: false, keyClearRequested: false, journaled: false });
    expect(await app.host.emergencyReset()).toEqual({ complete: false, journaled: false });

    // The journal was written, so a restart finishes it.
    lstatFailure.path = undefined;
    wipeMarkerWriteFailure.armed = false;
    expect(await app.emergencyReset()).toEqual({ complete: false, keyClearRequested: false, journaled: true });
    expect(await app.host.emergencyReset()).toEqual({ complete: false, journaled: true });
  });

  it("reports no journal for a wipe that fails after its journal was cleared", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: false } });
    const journal = join(dataDir, ".loam-wipe-phase");
    const setConfigValue = app.store.setConfigValue.bind(app.store);
    // The new transport key is written once more after the journal is gone: fail that write.
    app.store.setConfigValue = (key, value) => {
      if (key === "transportIdentity" && !existsSync(journal)) {
        throw new Error("disk full");
      }
      setConfigValue(key, value);
    };
    expect(await app.emergencyReset()).toEqual({ complete: false, keyClearRequested: false, journaled: false });
    expect(existsSync(journal)).toBe(false);
  });
});

describe("panic endpoint", () => {
  async function panic(app: LoamApp, token: string) {
    return app.server.inject({ method: "POST", url: "/api/panic", payload: { token } });
  }

  it("404s when the kill switch or token is not configured", async () => {
    const noKillSwitch = await makeApp();
    expect((await panic(noKillSwitch, "whatever")).statusCode).toBe(404);

    const noToken = await makeApp({ killSwitch: { enabled: true } });
    expect((await panic(noToken, "whatever")).statusCode).toBe(404);
  });

  it("wipes without authentication given the correct token, rejects wrong tokens", async () => {
    const app = await makeApp({
      killSwitch: { enabled: true, panicToken: "panic-token-0123456789" },
    });
    const admin = await newSession(app);

    await app.server.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: admin.cookie },
      payload: { type: "channelPost", channelId: "general", body: "to be wiped" },
    });

    // A wrong token answers 404 — identical to an unconfigured node — so the panic route can't be
    // fingerprinted; the message survives.
    expect((await panic(app, "wrong-token")).statusCode).toBe(404);
    expect(app.store.loadMessages().length).toBe(1);

    expect((await panic(app, "panic-token-0123456789")).statusCode).toBe(200);
    expect(app.store.loadMessages()).toEqual([]);
  });

  it("tells the token holder whether a restart finishes an incomplete wipe (code and journaled)", async () => {
    // One node per case: the first incomplete wipe leaves its node locked, so a second panic would meet the gate.
    for (const [journalWrites, expected] of [
      [false, { code: "wipe_unrecorded", journaled: false }],
      [true, { code: "wipe_incomplete", journaled: true }],
    ] as const) {
      const { app, dataDir } = await makeApp({
        killSwitch: { enabled: true, panicToken: "panic-token-0123456789" },
      });
      app.store.wipeAll = () => {
        throw new Error("disk full");
      };
      wipeMarkerWriteFailure.armed = !journalWrites;
      // With no journal the reset deletes the database files instead: that can't be verified here either.
      lstatFailure.path = journalWrites ? undefined : join(dataDir, "loam.db");
      const wipe = await panic(app, "panic-token-0123456789");
      expect(wipe.statusCode).toBe(503);
      expect(wipe.json()).toMatchObject(expected);
    }
  });

  it("rate-limits repeated attempts (indistinguishably) and blocks the wipe once tripped", async () => {
    const app = await makeApp({
      killSwitch: { enabled: true, panicToken: "panic-token-0123456789" },
    });
    const admin = await newSession(app);
    await app.server.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: admin.cookie },
      payload: { type: "channelPost", channelId: "general", body: "survives the brute force" },
    });

    // Every wrong attempt looks like a 404 (not a distinguishable 403/429).
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await panic(app, `wrong-${attempt}`)).statusCode).toBe(404);
    }

    // Once the attempt limiter trips, even the CORRECT token is refused (checked after the limiter)
    // and the node is NOT wiped.
    expect((await panic(app, "panic-token-0123456789")).statusCode).toBe(404);
    expect(app.store.loadMessages().length).toBe(1);
  });

  it("answers wrong tokens alike with or without a token set, and checks none once the attempt limit is spent", async () => {
    const nodes = {
      armed: await makeApp({ killSwitch: { enabled: true, panicToken: "panic-token-0123456789" } }),
      tokenless: await makeApp({ killSwitch: { enabled: true } }),
      off: await makeApp(),
    };
    const results: Record<string, { statuses: number[]; checks: number; entries: number }> = {};
    for (const [name, app] of Object.entries(nodes)) {
      secretChecks.count = 0;
      const statuses: number[] = [];
      // One past the attempt limit (5), inside the route limit (10 a minute).
      for (let attempt = 0; attempt < 6; attempt += 1) {
        statuses.push((await panic(app, `wrong-${attempt}`)).statusCode);
      }
      results[name] = { statuses, checks: secretChecks.count, entries: app.rateLimiterEntryCounts().panic };
    }
    const expected = { statuses: [404, 404, 404, 404, 404, 404], checks: 5, entries: 1 };
    expect(results).toEqual({ armed: expected, tokenless: expected, off: expected });
  });

  it("runs one reset for two valid tokens a moment apart, even when the first finishes inside the second's check", async () => {
    const app = await makeApp({ killSwitch: { enabled: true, panicToken: "panic-token-0123456789" } });
    const resets = vi.fn();
    (globalThis as { __loamHostReset?: () => void }).__loamHostReset = resets;
    cleanups.push(() => {
      delete (globalThis as { __loamHostReset?: () => void }).__loamHostReset;
    });
    let release = () => {};
    secretChecks.holds = [undefined, new Promise<void>((resolve) => (release = resolve))];

    const first = panic(app, "panic-token-0123456789");
    const second = panic(app, "panic-token-0123456789");
    expect((await first).statusCode).toBe(200);
    expect(resets).toHaveBeenCalledTimes(1);

    // Written after the reset: a second reset would take it too.
    const member = await newSession(app);
    const posted = await app.server.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: member.cookie },
      payload: { type: "channelPost", channelId: "general", body: "after the reset" },
    });
    expect(posted.statusCode).toBe(201);

    release();
    const late = await second;
    expect(late.statusCode).toBe(200);
    expect(late.json()).toEqual({ ok: true });
    expect(resets).toHaveBeenCalledTimes(1);
    expect(app.store.loadMessages().map((message) => ("body" in message ? message.body : ""))).toEqual(["after the reset"]);
    secretChecks.holds = [];
  });

  it("counts wrong tokens per address: a neighbour on the same IPv6 /64 can't lock the operator's real token out", async () => {
    const app = await makeApp({
      killSwitch: { enabled: true, panicToken: "panic-token-0123456789" },
    });
    const from = (remoteAddress: string, token: string) =>
      app.server.inject({ method: "POST", url: "/api/panic", payload: { token }, remoteAddress });

    // Past both the attempt limiter (5) and the route limiter (10/min), which count per address too.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      expect((await from("2001:db8:9:9::66", `wrong-${attempt}`)).statusCode).toBe(404);
    }
    // That address is now locked out, still with the same 404 and no limiter headers...
    const locked = await from("2001:db8:9:9::66", "panic-token-0123456789");
    expect(locked.statusCode).toBe(404);
    expect(Object.keys(locked.headers).filter((name) => name.startsWith("x-ratelimit") || name === "retry-after")).toEqual([]);
    // ...but the operator's phone on the same LAN still fires the wipe.
    expect((await from("2001:db8:9:9::5", "panic-token-0123456789")).statusCode).toBe(200);
  });

  it("answers 404 (never 429) even past the route-level rate limit", async () => {
    const app = await makeApp({
      killSwitch: { enabled: true, panicToken: "panic-token-0123456789" },
    });

    // The route allows 10/min; push well past it. Every rejection — including the route-level
    // rate-limit hit — must be a 404, so a 429 can never reveal that the panic route exists here.
    const codes: number[] = [];
    for (let attempt = 0; attempt < 13; attempt += 1) {
      codes.push((await panic(app, `wrong-${attempt}`)).statusCode);
    }
    expect(codes).not.toContain(429);
    expect(codes.every((code) => code === 404)).toBe(true);
  });

  it("sends no rate-limit headers, before or past the limit, that an absent route wouldn't", async () => {
    const app = await makeApp({
      killSwitch: { enabled: true, panicToken: "panic-token-0123456789" },
    });

    // A configured route used to answer with its own `x-ratelimit-limit` (and `retry-after` once
    // tripped) while an unknown path sent none, which told a prober the panic route exists.
    const absent = await app.server.inject({ method: "POST", url: "/api/not-a-route", payload: {} });
    for (let attempt = 0; attempt < 13; attempt += 1) {
      const response = await panic(app, `wrong-${attempt}`);
      const names = Object.keys(response.headers);
      expect(names.filter((name) => name.startsWith("x-ratelimit") || name === "retry-after")).toEqual([]);
      expect(names.sort()).toEqual(Object.keys(absent.headers).sort());
    }
  });
});

describe("Emergency Reset sweeps preserve-recovery snapshots in every branch", () => {
  /** Plant a `.loam-recovery-*` snapshot dir (with an old DB copy) + the recovery anchor after boot. */
  function plantRecoveryArtifacts(dataDir: string): string[] {
    const snapshot = join(dataDir, ".loam-recovery-1700000000000-abcd");
    mkdirSync(join(snapshot, "avatars"), { recursive: true });
    writeFileSync(join(snapshot, "loam.db"), "old still-readable database");
    writeFileSync(join(snapshot, "avatars", "a.png"), "old avatar");
    const anchor = join(dataDir, ".loam-recovery-state");
    writeFileSync(anchor, ".loam-recovery-1700000000000-abcd");
    return [snapshot, anchor];
  }

  async function wipe(app: LoamApp): Promise<number> {
    const admin = await newSession(app);
    const res = await app.server.inject({
      method: "POST",
      url: "/api/admin/kill-switch",
      headers: { cookie: admin.cookie },
      payload: { confirm: "wipe" },
    });
    return res.statusCode;
  }

  it("plaintext (logical) wipe removes the snapshot dir and the anchor", async () => {
    const { app, dataDir } = await makeApp({ killSwitch: { enabled: true } });
    const planted = plantRecoveryArtifacts(dataDir);
    expect(await wipe(app)).toBe(200);
    for (const path of planted) {
      expect(existsSync(path)).toBe(false);
    }
  });

  it("ephemeral-key (cryptographic) wipe removes the snapshot dir and the anchor", async () => {
    const { app, dataDir } = await makeApp(
      { killSwitch: { enabled: true } },
      { ephemeralDbKey: true, dbEncryptionMode: "ephemeral" },
    );
    const planted = plantRecoveryArtifacts(dataDir);
    expect(await wipe(app)).toBe(200);
    for (const path of planted) {
      expect(existsSync(path)).toBe(false);
    }
  });
});
