/**
 * The setup screens' side effects, before the embedded server starts: finding a previous network, keeping
 * the remembered answers, and preparing a new network (its storage mode, fresh keys, and the starting
 * configuration the launcher writes). The decisions themselves live in setup.ts.
 */
import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';

import {
  clearStoredDbKeys,
  createNewNetworkOperation,
  type DbEncryptionMode,
  clearStoredPassphrase,
  DB_ENCRYPTION_MODE_READ_ERROR,
  getDbEncryptionMode,
  queueNewNetworkOperation,
  restoreStoredDbKeys,
  setDbEncryptionMode,
  snapshotStoredDbKeys,
} from '@/lib/db-encryption';
import { t, type AppLocale } from '@/lib/i18n';
import {
  loadPendingNewNetwork,
  PENDING_NEW_NETWORK_ITEM,
  readPendingNewNetworkItem,
  serializeNewNetworkOperation,
  writePendingNewNetworkItem,
} from '@/lib/pending-new-network';
import {
  hasContinuableNetwork,
  parseSetupRecord,
  presetConfig,
  presetDbMode,
  SETUP_RECORD_ITEM,
  type SetupRecord,
} from '@/lib/setup';

// The launcher's data folder: nodejs-mobile's `datadir()` and Expo's documentDirectory are both the app's
// `getFilesDir()`, and main.js keeps the node under `loam/` there.
const DATA_DIR = `${FileSystem.documentDirectory}loam/`;

/** Whether `uri` exists, or `ifUnknown` when that can't be read. */
async function exists(uri: string, ifUnknown: boolean): Promise<boolean> {
  try {
    return (await FileSystem.getInfoAsync(uri)).exists;
  } catch {
    return ifUnknown;
  }
}

/**
 * Whether a previous network can be continued (see `hasContinuableNetwork`). Every unknown errs towards
 * "there's a network to keep": an unreadable database counts as present, and an unreadable ephemeral marker
 * as absent, so a read failure can never make setup offer to start over without the hold-to-erase step.
 * A stored new network the launcher hasn't applied yet also counts: Continue sends it again. So does one that
 * can't be read: it may hold a setup that already cleared the previous keys, and Continue then locks until
 * it can be read, where a fresh start would lose it.
 */
export async function detectPreviousNetwork(): Promise<boolean> {
  const [database, ephemeralMarker, newNetwork] = await Promise.all([
    exists(`${DATA_DIR}loam.db`, true),
    exists(`${DATA_DIR}.loam-db-ephemeral`, false),
    loadPendingNewNetwork(),
  ]);
  // `newNetwork` is the stored operation or PENDING_NEW_NETWORK_UNREADABLE: both count.
  return hasContinuableNetwork({ database, ephemeralMarker, newNetworkQueued: newNetwork !== undefined });
}

/**
 * Record the chosen storage mode where the launcher's boot decision reads it (main.js `readDbModeHint`),
 * before the runtime starts. Without it, a fresh install whose key handoff then failed (a timeout, a
 * Keystore read error) has no hint and no database, which the launcher treats as nothing to protect and
 * boots unencrypted; with it, an encrypted choice locks instead and Retry resends it. Written in place and
 * read back: a torn write reads as malformed, which the launcher also locks on, so the failure direction
 * is always safe. The launcher rewrites it once the mode is resolved.
 */
async function writeModeHint(mode: DbEncryptionMode): Promise<boolean> {
  const hint = `${DATA_DIR}.loam-db-mode-hint`;
  try {
    await FileSystem.makeDirectoryAsync(DATA_DIR, { intermediates: true });
    await FileSystem.writeAsStringAsync(hint, mode);
    return (await FileSystem.readAsStringAsync(hint)).trim() === mode;
  } catch {
    return false;
  }
}

export async function loadSetupRecord(): Promise<SetupRecord | undefined> {
  try {
    return parseSetupRecord(await SecureStore.getItemAsync(SETUP_RECORD_ITEM));
  } catch {
    return undefined;
  }
}

export function saveSetupRecord(record: SetupRecord): Promise<void> {
  return SecureStore.setItemAsync(SETUP_RECORD_ITEM, JSON.stringify(record)).catch(() => undefined);
}

/**
 * Forget the setup record, and any new network still stored for the launcher (an Emergency Reset erased the
 * network they describe; a stored operation left behind would be sent again at the next launch and recreate
 * it, under its old name). Never rejects.
 */
export async function clearSetupRecord(): Promise<void> {
  await SecureStore.deleteItemAsync(SETUP_RECORD_ITEM).catch(() => undefined);
  // Best effort like the setup record, but tried twice: the operation holds the network's name and settings,
  // and a copy left behind is sent to the launcher again at the next launch.
  if (!(await writePendingNewNetworkItem(null))) {
    await writePendingNewNetworkItem(null);
  }
}

export type PrepareResult = { ok: true } | { ok: false; error: string };

/**
 * Get everything ready for a new network, before the server starts: set the preset's storage mode, record
 * it for the launcher, forget the previous network's device keys (so anything of it left on flash stays
 * unreadable, and a new passphrase network derives a new key even from the same passphrase), and queue the
 * starting configuration, which also tells the launcher to empty the data folder first. The configuration is
 * stored (pending-new-network.ts) before the keys are cleared, so a kill before the launcher applies it
 * doesn't lose it; a failure to store it stops here, before anything that can't be undone. A passphrase
 * network chosen through "Choose every setting myself" keeps passphrase mode, but every stored passphrase
 * item is forgotten, so its first passphrase is typed (twice) at start-up.
 *
 * A failed preparation must leave the previous network openable, not locked out of its own database. So
 * both key items are read first (no snapshot, no change at all), the reversible writes (mode, hint) come
 * before the key clear, and on any failure everything goes back in reverse: the keys (the clear may have
 * removed one item before failing on the other), then the mode, then the hint. A rollback that doesn't
 * fully land says so, rather than passing for a clean failure.
 */
export async function prepareNewNetwork(record: SetupRecord, locale: AppLocale): Promise<PrepareResult> {
  const current = await getDbEncryptionMode();
  if (current === DB_ENCRYPTION_MODE_READ_ERROR) {
    return { ok: false, error: t('newNetwork.readSettingsFailed') };
  }
  // "Choose every setting myself" keeps an encrypted mode already chosen, and otherwise encrypts like
  // Community: an unset mode reads as 'off' (that's how installs from before encryption read), and a new
  // network must never be unencrypted by default. Plaintext stays a later opt-in, in Encryption settings.
  const target = presetDbMode(record.preset) ?? (current === 'off' ? 'persistent' : current);
  const keys = await snapshotStoredDbKeys();
  if (!keys) {
    return { ok: false, error: t('newNetwork.readKeysFailed') };
  }
  // An operation an earlier, unapplied setup stored: put back if this one fails, since that setup already
  // cleared the keys of the network before it. Unreadable: stop before changing anything, since a rollback
  // would otherwise delete what it couldn't read.
  const storedBefore = await readPendingNewNetworkItem();
  if (!storedBefore) {
    return { ok: false, error: t('hostError.secureStore', { error: PENDING_NEW_NETWORK_ITEM }) };
  }
  const operation = createNewNetworkOperation(
    presetConfig(record.preset, record.nodeName, locale, record.connection === 'join' ? record.peer : undefined),
  );
  /**
   * Undo everything done so far; the error says whether the previous network was fully put back.
   * `markMayHaveLanded`: the write of the cleared mark wasn't proven either way, so the stored operation may
   * read as cleared.
   */
  const rollBack = async (
    error: string,
    keysTouched: boolean,
    operationStored: boolean,
    markMayHaveLanded = false,
  ): Promise<PrepareResult> => {
    // A launch that found the cleared mark beside the restored keys would clear nothing and key the new
    // network with the previous network's secret (the app can be killed between the two writes below). So
    // the stored copy goes back to not cleared first: a launch that finds that clears the keys again. If
    // that can't be proven, nothing more is undone. The keys stay cleared and the mode chosen, which is where
    // a finished setup leaves them, and the next launch starts the new network.
    if (markMayHaveLanded && !(await writePendingNewNetworkItem(serializeNewNetworkOperation(operation, false)))) {
      return { ok: false, error: t('newNetwork.rollbackIncomplete', { error }) };
    }
    const keysBack = keysTouched ? await restoreStoredDbKeys(keys) : true;
    const operationBack = operationStored ? await writePendingNewNetworkItem(storedBefore.value) : true;
    const modeBack = target === current || (await setDbEncryptionMode(current)).ok;
    const hintBack = await writeModeHint(current);
    return keysBack && operationBack && modeBack && hintBack
      ? { ok: false, error }
      : { ok: false, error: t('newNetwork.rollbackIncomplete', { error }) };
  };
  if (target !== current) {
    const set = await setDbEncryptionMode(target);
    if (!set.ok) {
      return { ok: false, error: set.error ?? t('newNetwork.saveModeFailed') };
    }
  }
  if (!(await writeModeHint(target))) {
    return rollBack(t('newNetwork.saveHintFailed'), false, false);
  }
  // Stored before the first step that can't be undone: from the key clear on, the previous network can't be
  // opened, so a launch after the app is killed must still find this operation and send it again. Stored as
  // not cleared: a launch that finds it so runs the clear itself (db-encryption.ts `restorePendingNewNetwork`).
  if (!(await writePendingNewNetworkItem(serializeNewNetworkOperation(operation, false)))) {
    return rollBack(t('hostError.secureStore', { error: PENDING_NEW_NETWORK_ITEM }), false, true);
  }
  const cleared = await clearStoredDbKeys();
  if (!cleared.ok) {
    return rollBack(cleared.error ?? t('newNetwork.clearKeysFailed'), true, true);
  }
  // Marked cleared before the new network can mint its device secret, so no later launch clears it. If the
  // mark doesn't land, a launch after the mint would delete that secret: undo instead.
  if (!(await writePendingNewNetworkItem(serializeNewNetworkOperation(operation, true)))) {
    return rollBack(t('hostError.secureStore', { error: PENDING_NEW_NETWORK_ITEM }), true, true, true);
  }
  // Whatever the new mode: a passphrase typed for the previous network's next start would otherwise key a new
  // passphrase network without the host being asked, and its "passphrase set" record would let them type a
  // first passphrase only once. Best effort, after every step above, so a failure here can't undo or stop
  // the setup.
  await clearStoredPassphrase().catch(() => undefined);
  queueNewNetworkOperation(operation);
  return { ok: true };
}
