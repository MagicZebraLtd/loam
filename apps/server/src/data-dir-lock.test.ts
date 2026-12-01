// One node per data folder: a second start on a folder that is in use is refused before it touches anything.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DATA_DIR_LOCK_FILE, DataDirInUseError, lockDataDir } from "./data-dir-lock.js";
import { startEmbeddedServer } from "./embedded.js";

const cleanup: (() => Promise<void> | void)[] = [];
const envKeys = ["LOAM_DATA_DIR", "LOAM_CLIENT_DIST", "HOST", "PORT", "CLIENT_PORT", "LOAM_DB_KEY", "LOAM_DB_ENCRYPTION_MODE"];
const saved: Record<string, string | undefined> = {};
const quiet = { write: () => undefined };

afterEach(async () => {
  while (cleanup.length) {
    await cleanup.pop()?.();
  }
  for (const key of envKeys) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
});

/** A temp folder removed after the test. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A port nothing is listening on right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("lockDataDir", () => {
  it("refuses a second holder and lets the folder go on release", async () => {
    const dataDir = tempDir("loam-lock-test-");
    const first = await lockDataDir(dataDir, 0);

    const refused = await lockDataDir(dataDir, 0).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DataDirInUseError);
    expect(refused).toMatchObject({ code: "data_dir_in_use", dataDir });

    first.release();
    first.release(); // a second release is harmless
    const second = await lockDataDir(dataDir, 0);
    second.release();
  });

  it("waits for a holder that lets go in time", async () => {
    const dataDir = tempDir("loam-lock-test-");
    const first = await lockDataDir(dataDir, 0);
    const waiting = lockDataDir(dataDir, 5_000);
    first.release();
    const second = await waiting;
    second.release();
  });

  it("creates a missing folder, and its file never looks like a database file", async () => {
    const dataDir = join(tempDir("loam-lock-test-"), "not-yet");
    const lock = await lockDataDir(dataDir, 0);
    expect(existsSync(join(dataDir, DATA_DIR_LOCK_FILE))).toBe(true);
    // A start-fresh moves every `loam.db*` file aside and then requires that none is left.
    expect(readdirSync(dataDir).some((name) => name.startsWith("loam.db"))).toBe(false);
    lock.release();
  });
});

describe("startEmbeddedServer with exclusiveDataDir", () => {
  it("refuses a second node on the folder, leaves the first serving, and frees the folder when it closes", async () => {
    for (const key of envKeys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    const dataDir = tempDir("loam-lock-test-");
    const clientDir = tempDir("loam-lock-client-");
    mkdirSync(clientDir, { recursive: true });
    process.env.LOAM_DATA_DIR = dataDir;
    process.env.LOAM_CLIENT_DIST = clientDir;
    process.env.HOST = "127.0.0.1";

    process.env.PORT = String(await freePort());
    const first = await startEmbeddedServer({ logStream: quiet, handleSignals: false, exclusiveDataDir: true });
    let firstOpen = true;
    cleanup.push(async () => {
      if (firstOpen) {
        await first.close();
      }
    });

    // What `loamnet` does when its port is taken: the next port, the same folder.
    process.env.PORT = String(await freePort());
    await expect(
      startEmbeddedServer({ logStream: quiet, handleSignals: false, exclusiveDataDir: true }),
    ).rejects.toMatchObject({ code: "data_dir_in_use" });
    expect((await first.server.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);

    await first.close();
    firstOpen = false;
    const next = await startEmbeddedServer({ logStream: quiet, handleSignals: false, exclusiveDataDir: true });
    cleanup.push(() => next.close());
    expect((await next.server.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
  }, 30_000);

  it("gives the folder back when the node fails to start", async () => {
    for (const key of envKeys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    const dataDir = tempDir("loam-lock-test-");
    const clientDir = tempDir("loam-lock-client-");
    process.env.LOAM_DATA_DIR = dataDir;
    process.env.LOAM_CLIENT_DIST = clientDir;
    process.env.HOST = "127.0.0.1";

    // Another program holds the port, so the start fails after the lock was taken.
    const squatter = createServer();
    await new Promise<void>((resolve) => squatter.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => squatter.close(() => resolve())));
    process.env.PORT = String((squatter.address() as AddressInfo).port);
    await expect(
      startEmbeddedServer({ logStream: quiet, handleSignals: false, exclusiveDataDir: true }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });

    const lock = await lockDataDir(dataDir, 0);
    lock.release();
  }, 30_000);
});
