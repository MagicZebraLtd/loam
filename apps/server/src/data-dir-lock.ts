// One node per data folder. Two nodes on one folder each keep their own in-memory copy over the same
// database and never see each other's writes: an Emergency Reset on one leaves the other serving everything,
// and an ephemeral-key start deletes the database the first is still using. `loamnet` steps to the next free
// port when its own is taken, so a second `loam` in another terminal used to start exactly that way.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** The lock file. Its name must not start with the database's (`loam.db`): a start-fresh moves every such file
 *  aside and then requires that none is left (store-lifecycle.ts). */
export const DATA_DIR_LOCK_FILE = ".loam-node.lock";

/** How long a start waits for a lock that is held, so a restart that overlaps the old process for a moment
 *  (`tsx watch`, a service manager) doesn't fail. */
const DEFAULT_WAIT_MS = 2_000;
const RETRY_EVERY_MS = 100;

/** Another node is running on this data folder. */
export class DataDirInUseError extends Error {
  readonly code = "data_dir_in_use";

  constructor(readonly dataDir: string) {
    super(`Another LOAM node is already running on ${dataDir}.`);
    this.name = "DataDirInUseError";
  }
}

export type DataDirLock = {
  /** Give the folder up. Safe to call more than once. */
  release(): void;
};

type LockDatabase = { exec(sql: string): void; close(): void };

/**
 * Take the folder for this process, or throw {@link DataDirInUseError} when another process holds it.
 *
 * The lock is an open write transaction on an empty SQLite file beside the database, so it is the operating
 * system's file lock: it ends when this process does, however it dies, and there is no stale state to clean
 * up or process id to trust. SQLite's locking is what the database beside it already relies on.
 *
 * Uses the built-in `node:sqlite`, so it is for the entry points that run on desktop Node (`loamnet`, the
 * bare server). The Android host has no `node:sqlite` and is one process per install; the desktop app holds
 * Electron's single-instance lock.
 *
 * @param dataDir - The node's data folder (created private to this user when it doesn't exist, as `buildApp` does)
 * @param waitMs - How long to keep trying while the lock is held
 * @returns The held lock
 */
export async function lockDataDir(dataDir: string, waitMs = DEFAULT_WAIT_MS): Promise<DataDirLock> {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (path: string) => LockDatabase;
  };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;

  for (;;) {
    const db = new DatabaseSync(join(dataDir, DATA_DIR_LOCK_FILE));
    try {
      db.exec("BEGIN EXCLUSIVE");
      return heldLock(db);
    } catch (error) {
      db.close();
      if (!isBusy(error)) {
        throw error;
      }
      if (Date.now() >= deadline) {
        throw new DataDirInUseError(dataDir);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_EVERY_MS));
    }
  }
}

/** The lock over an open transaction: releasing ends the transaction and closes the file. */
function heldLock(db: LockDatabase): DataDirLock {
  let held = true;
  return {
    release() {
      if (!held) {
        return;
      }
      held = false;
      try {
        db.exec("ROLLBACK");
      } catch {
        // Closing ends the transaction anyway.
      }
      db.close();
    },
  };
}

/**
 * SQLITE_BUSY (5) or SQLITE_LOCKED (6): another connection holds the file. Anything else is a real failure.
 * The message is checked as well, for a Node version whose `node:sqlite` errors don't carry `errcode`.
 */
function isBusy(error: unknown): boolean {
  const { errcode, message } = (error ?? {}) as { errcode?: unknown; message?: unknown };
  return errcode === 5 || errcode === 6 || (typeof message === "string" && /database (table )?is locked/i.test(message));
}
