// A database that won't open because of the STORAGE (a full or read-only disk, a file another program has
// locked) is not an unreadable database: the key is fine and so is the file. These cases pin that the boot
// path reports `db_storage_unavailable`, touches nothing, and never honours a start-fresh confirmation for it.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildApp, type LoamApp } from "./app.js";
import { storageFailureReason } from "./db.js";
import { makeApp, newSession, teardownApps } from "./test-support/app-harness.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});
// The last block boots its nodes through the shared harness.
afterEach(teardownApps);

/** Capture what the node reports to the Android launcher's boot bridge. */
function installFakeBootBridge(): { message: string; code: string }[] {
  const reports: { message: string; code: string }[] = [];
  (globalThis as unknown as { __loamReportBootError?: (message: string, code: string) => void }).__loamReportBootError = (message, code) =>
    reports.push({ message, code });
  cleanups.push(() => {
    delete (globalThis as unknown as { __loamReportBootError?: unknown }).__loamReportBootError;
  });
  return reports;
}

type KeyOptions = { dbEncryptionKey?: string; dbEncryptionMode?: "persistent" | "passphrase" };

/** A node that ran, stored one post and closed cleanly: a healthy database in `dataDir`. */
async function closedNodeWithOnePost(options: KeyOptions = {}): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), "loam-storage-test-"));
  cleanups.push(() => {
    chmodSync(dataDir, 0o700);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const app = await buildApp({ requireRulesAcceptance: false, dataDir, logger: false, ...options });
  const config = await app.server.inject({ method: "GET", url: "/api/config" });
  const cookie = String(config.headers["set-cookie"]).split(";")[0] as string;
  const posted = await app.server.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { type: "channelPost", channelId: "general", body: "written before the disk filled" },
  });
  expect(posted.statusCode).toBe(201);
  await app.close();
  return dataDir;
}

function boot(dataDir: string, options: KeyOptions = {}): Promise<LoamApp> {
  return buildApp({ requireRulesAcceptance: false, dataDir, logger: false, ...options });
}

/** Hold the database the way another program would: an exclusive lock from a second connection. */
function lockDatabase(dataDir: string): void {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
  };
  const other = new DatabaseSync(join(dataDir, "loam.db"));
  other.exec("PRAGMA locking_mode = EXCLUSIVE");
  other.exec("BEGIN EXCLUSIVE");
  cleanups.push(() => other.close());
}

/** A directory nothing can be created in, which is what a full disk is to SQLite's `-wal` and `-shm` files. */
const canMakeReadOnly = process.platform !== "win32" && process.getuid?.() !== 0;

describe("storageFailureReason", () => {
  it("recognises both drivers' storage failures and the operating system's", () => {
    // node:sqlite: the numeric result code, extended codes included (SQLITE_IOERR_WRITE is 10 | 3 << 8).
    expect(storageFailureReason({ code: "ERR_SQLITE_ERROR", errcode: 14, message: "unable to open database file" })).toBe(
      "SQLITE_CANTOPEN: unable to open database file",
    );
    expect(storageFailureReason({ code: "ERR_SQLITE_ERROR", errcode: 13, message: "database or disk is full" })).toMatch(/^SQLITE_FULL: /);
    expect(storageFailureReason({ code: "ERR_SQLITE_ERROR", errcode: 778, message: "disk I/O error" })).toMatch(/^SQLITE_IOERR: /);
    expect(storageFailureReason({ code: "ERR_SQLITE_ERROR", errcode: 5, message: "database is locked" })).toMatch(/^SQLITE_BUSY: /);
    // better-sqlite3: the name, with a suffix for an extended code.
    expect(storageFailureReason({ code: "SQLITE_CANTOPEN", message: "unable to open database file" })).toMatch(/^SQLITE_CANTOPEN: /);
    expect(storageFailureReason({ code: "SQLITE_IOERR_WRITE", message: "disk I/O error" })).toMatch(/^SQLITE_IOERR_WRITE: /);
    expect(storageFailureReason({ code: "SQLITE_READONLY_DIRECTORY", message: "attempt to write a readonly database" })).toBeDefined();
    // Node's own file errors.
    expect(storageFailureReason(Object.assign(new Error("ENOSPC: no space left on device, open 'x'"), { code: "ENOSPC" }))).toMatch(/^ENOSPC: /);
  });

  it("leaves a wrong key, a damaged file and everything else to the recovery chain", () => {
    expect(storageFailureReason({ code: "ERR_SQLITE_ERROR", errcode: 26, message: "file is not a database" })).toBeUndefined();
    expect(storageFailureReason({ code: "SQLITE_NOTADB", message: "file is not a database" })).toBeUndefined();
    expect(storageFailureReason({ code: "ERR_SQLITE_ERROR", errcode: 11, message: "database disk image is malformed" })).toBeUndefined();
    expect(storageFailureReason({ code: "SQLITE_CORRUPT", message: "database disk image is malformed" })).toBeUndefined();
    expect(storageFailureReason({ code: "ERR_SQLITE_ERROR", errcode: 1, message: "no such table" })).toBeUndefined();
    // A name that only starts like one of ours is not one of ours.
    expect(storageFailureReason({ code: "SQLITE_FULLISH" })).toBeUndefined();
    expect(storageFailureReason(new Error("Refusing to use the database: it was opened with an encryption key but is PLAINTEXT on disk"))).toBeUndefined();
    expect(storageFailureReason(undefined)).toBeUndefined();
    expect(storageFailureReason("SQLITE_FULL")).toBeUndefined();
  });
});

describe("a database the storage won't let the node open", () => {
  it("is not reported as a wrong key when another program holds the file, and a start-fresh confirmation is not honoured", async () => {
    const dataDir = await closedNodeWithOnePost();
    const before = readFileSync(join(dataDir, "loam.db"));
    lockDatabase(dataDir);
    // A confirmation left from an earlier screen: before the fix this moved the healthy database aside.
    writeFileSync(join(dataDir, ".loam-db-start-fresh"), "preserve");
    const reports = installFakeBootBridge();

    await expect(boot(dataDir)).rejects.toMatchObject({ code: "db_storage_unavailable" });

    expect(reports.map((report) => report.code)).toEqual(["db_storage_unavailable"]);
    expect(reports[0]?.message).toMatch(/SQLITE_BUSY|SQLITE_LOCKED|SQLITE_CANTOPEN/);
    expect(readdirSync(dataDir).filter((name) => name.startsWith(".loam-recovery-"))).toEqual([]);
    expect(readFileSync(join(dataDir, "loam.db")).equals(before)).toBe(true);
  });

  it.skipIf(!canMakeReadOnly)("is not reported as a wrong key when nothing can be created beside it (a full disk)", async () => {
    const dataDir = await closedNodeWithOnePost();
    const before = readFileSync(join(dataDir, "loam.db"));
    chmodSync(dataDir, 0o500);
    const reports = installFakeBootBridge();

    await expect(boot(dataDir)).rejects.toMatchObject({ code: "db_storage_unavailable" });
    expect(reports.map((report) => report.code)).toEqual(["db_storage_unavailable"]);

    // Space comes back: the same database opens, with the post still in it.
    chmodSync(dataDir, 0o700);
    expect(readFileSync(join(dataDir, "loam.db")).equals(before)).toBe(true);
    const app = await boot(dataDir);
    cleanups.push(() => app.close());
    expect(app.store.loadMessages().some((message) => "body" in message && message.body === "written before the disk filled")).toBe(true);
  });

  it.skipIf(!canMakeReadOnly)("says the same for an encrypted database, whose key is right", async () => {
    const key = { dbEncryptionKey: "the right key", dbEncryptionMode: "persistent" } as const;
    const dataDir = await closedNodeWithOnePost(key);
    chmodSync(dataDir, 0o500);
    const reports = installFakeBootBridge();

    await expect(boot(dataDir, key)).rejects.toMatchObject({ code: "db_storage_unavailable" });
    expect(reports.map((report) => report.code)).toEqual(["db_storage_unavailable"]);

    chmodSync(dataDir, 0o700);
    const app = await boot(dataDir, key);
    cleanups.push(() => app.close());
    expect(app.store.loadMessages().some((message) => "body" in message && message.body === "written before the disk filled")).toBe(true);
  });

  it("still reports a wrong key as an unreadable database", async () => {
    const dataDir = await closedNodeWithOnePost({ dbEncryptionKey: "the right key", dbEncryptionMode: "persistent" });
    const reports = installFakeBootBridge();

    await expect(boot(dataDir, { dbEncryptionKey: "a wrong key", dbEncryptionMode: "persistent" })).rejects.toMatchObject({
      code: "db_encryption_unreadable",
    });
    expect(reports.map((report) => report.code)).toEqual(["db_encryption_unreadable"]);
  });
});

// When the host's disk fills while the node RUNS, every write fails inside SQLite. The member must get an
// answer that names the cause (507 `storage_unavailable`), not the generic 500, and nothing half-written may
// be served. Any other failure keeps the generic 500.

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
      expect(response.json()).toEqual({ error: "The host's storage is full", code: "storage_unavailable" });
      expect(await servedBodies(app, alice.cookie)).not.toContain("will not fit");
    });
  }

  // A locked or read-only file is a storage failure too, but not a full disk: "out of storage" would be wrong.
  const otherFailures = {
    "an ordinary error": () => new Error("boom"),
    "a locked database": () => Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 }),
    "a read-only database": () => Object.assign(new Error("attempt to write a readonly database"), { code: "SQLITE_READONLY" }),
  };

  for (const [name, failure] of Object.entries(otherFailures)) {
    it(`keeps the generic 500 internal_error for ${name}`, async () => {
      const { app } = await makeApp();
      const alice = await newSession(app);
      app.store.insertMessage = () => {
        throw failure();
      };

      const response = await post(app, alice.cookie, "goes nowhere");

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: "Internal server error", code: "internal_error" });
      expect(await servedBodies(app, alice.cookie)).not.toContain("goes nowhere");
    });
  }

  // A settings save stores its row inside `commitAdminConfig`, which catches the error itself, so the route
  // must word the full disk on its own rather than leave it to the global error handler.
  const settingsFailures = {
    "a full disk": {
      failure: fullDiskErrors["node:sqlite"],
      status: 507,
      body: { error: "The host's storage is full", code: "storage_unavailable" },
    },
    "an ordinary error": {
      failure: () => new Error("boom"),
      status: 500,
      body: { error: "Internal server error", code: "internal_error" },
    },
  };

  for (const [name, { failure, status, body }] of Object.entries(settingsFailures)) {
    it(`answers a settings save that can't be stored because of ${name} with ${status}, and changes nothing`, async () => {
      const { app } = await makeApp();
      const admin = await newSession(app);
      expect(admin.isAdmin).toBe(true);
      app.store.setConfigValue = () => {
        throw failure();
      };

      const response = await app.server.inject({
        method: "PATCH",
        url: "/api/admin/config",
        headers: { cookie: admin.cookie },
        payload: { node: { name: "Renamed on a full disk" } },
      });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual(body);
      const settings = (
        await app.server.inject({ method: "GET", url: "/api/admin/config", headers: { cookie: admin.cookie } })
      ).json() as { node: { name: string } };
      expect(settings.node.name).not.toBe("Renamed on a full disk");
    });
  }
});
