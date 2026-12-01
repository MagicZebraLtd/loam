/**
 * The new network the setup screens queue for the launcher (db-encryption.ts `pendingNewNetwork`), kept in
 * SecureStore as well as in memory. Without the stored copy, Android killing the app before the launcher
 * marks its data folder (new-network.js `.loam-setup-pending`) lost the operation, and the next launch
 * offered to continue the previous network, then booted the old configuration under the new storage mode.
 * Stored before the previous network's keys are cleared, removed once the launcher acknowledges it, and
 * replaced by a newer one; a launch loads it before answering the launcher's first key request and sends it
 * again under the same id, which the launcher applies once (a repeat is a no-op).
 */
import * as SecureStore from 'expo-secure-store';

export type NewNetworkOperation = { id: string; config: Record<string, unknown> };

/**
 * The SecureStore item. The configuration can hold a single-use sync link code (a "Join another LOAM network"
 * setup), so it is kept here and nowhere else: never AsyncStorage, a file or a log line.
 */
export const PENDING_NEW_NETWORK_ITEM = 'loam.newNetwork';

// The launcher's own rule for an operation id (nodejs-project-template/new-network.js `OPERATION_ID`).
const OPERATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Parse the stored operation; anything malformed counts as none. */
export function parseNewNetworkOperation(value: string | null | undefined): NewNetworkOperation | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const raw = JSON.parse(value) as { id?: unknown; config?: unknown } | null;
    if (
      raw &&
      typeof raw.id === 'string' &&
      OPERATION_ID.test(raw.id) &&
      raw.config &&
      typeof raw.config === 'object' &&
      !Array.isArray(raw.config)
    ) {
      return { id: raw.id, config: raw.config as Record<string, unknown> };
    }
  } catch {
    // Not JSON: treat as none.
  }
  return undefined;
}

/** The text {@link parseNewNetworkOperation} reads back. */
export function serializeNewNetworkOperation(operation: NewNetworkOperation): string {
  return JSON.stringify({ id: operation.id, config: operation.config });
}

/**
 * What a launch sends: an operation queued in this process wins (setup stored it before queuing it, so it is
 * the stored one or newer); otherwise the stored one from before the app was killed.
 */
export function restoredNewNetwork(
  inMemory: NewNetworkOperation | undefined,
  stored: NewNetworkOperation | undefined,
): NewNetworkOperation | undefined {
  return inMemory ?? stored;
}

/** Whether a `loam-new-network-applied` payload acknowledges `pending` (only that exact operation). */
export function acknowledgesNewNetwork(pending: NewNetworkOperation | undefined, payload: unknown): boolean {
  const id = (payload as { id?: unknown } | undefined)?.id;
  return pending !== undefined && typeof id === 'string' && id === pending.id;
}

/**
 * Write `value` to the item (null removes it) and read it back. False when it didn't land or can't be
 * proven to have landed. Never rejects, never logs the value.
 */
export async function writePendingNewNetworkItem(value: string | null): Promise<boolean> {
  try {
    if (value === null) {
      await SecureStore.deleteItemAsync(PENDING_NEW_NETWORK_ITEM);
    } else {
      await SecureStore.setItemAsync(PENDING_NEW_NETWORK_ITEM, value);
    }
    return (await SecureStore.getItemAsync(PENDING_NEW_NETWORK_ITEM)) === value;
  } catch {
    return false;
  }
}

/** The item as stored, for setup to put back if preparing fails. An unreadable item reads as none. */
export async function readPendingNewNetworkItem(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(PENDING_NEW_NETWORK_ITEM);
  } catch {
    return null;
  }
}

/**
 * The stored operation, if a valid one is there. A corrupt or unreadable item counts as none and is removed
 * (best effort), so it can't block a launch: setup then behaves as it did before the item existed.
 */
export async function loadPendingNewNetwork(): Promise<NewNetworkOperation | undefined> {
  let value: string | null;
  try {
    value = await SecureStore.getItemAsync(PENDING_NEW_NETWORK_ITEM);
  } catch {
    await writePendingNewNetworkItem(null);
    return undefined;
  }
  const operation = parseNewNetworkOperation(value);
  if (value !== null && !operation) {
    await writePendingNewNetworkItem(null);
  }
  return operation;
}
