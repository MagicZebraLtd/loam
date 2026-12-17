/**
 * Emergency Reset from the host menu: ask the launcher (main.js `loam-emergency-reset`) to run the server's
 * in-process wipe, and wait for its answer. Mirrors `requestDbStartFresh`'s round trip. Never throws: a
 * timeout, a host that isn't running yet, or a thrown `post()` all resolve to `{ ok: false, error }`.
 */
import { awaitWithin } from './await-within';
import { addOwnListener } from './bridge-listener';
import type { BridgeChannel } from './db-encryption';
import { hostErrorText, hostNoResponseText } from './host-errors';

export type EmergencyResetResult =
  /**
   * The wipe ran; `complete` is false when deletion couldn't be fully verified (the node stays locked).
   * `keyClear` is true when the launcher handed this app the device-key clear (`loam-wipe-restart`).
   * `journaled` is false when the server couldn't record the wipe on disk before starting it: an incomplete
   * wipe is then NOT finished by the next boot, and the reset has to be run again (main.js `resetReply`).
   */
  | { ok: true; complete: boolean; keyClear: boolean; journaled: boolean }
  | { ok: false; error: string };

/**
 * What the reset screen does with a result:
 *   - 'close'      everything is erased: close LOAM, so the next launch is a clean start on setup;
 *   - 'key-clear'  erased, but the device key is still being cleared (index.tsx `attemptWipeKeyClear`,
 *                  which closes LOAM once the clear is verified, or shows why it couldn't): never close
 *                  before that, or the clear could be cut off;
 *   - 'incomplete' some data couldn't be erased and verified gone: the node stays locked and the screen
 *                  says so (reopening LOAM finishes the erase from the wipe journal), never closing as if it
 *                  had worked;
 *   - 'unrecorded' the same, but the wipe journal couldn't be written first, so reopening does NOT finish
 *                  the erase: the screen says the reset didn't finish and asks for it to be run again;
 *   - 'failed'     the reset didn't run.
 */
export type ResetOutcome = 'close' | 'key-clear' | 'incomplete' | 'unrecorded' | 'failed';

export function resetOutcome(result: EmergencyResetResult): ResetOutcome {
  if (!result.ok) {
    return 'failed';
  }
  if (!result.complete) {
    return result.journaled ? 'incomplete' : 'unrecorded';
  }
  return result.keyClear ? 'key-clear' : 'close';
}

/** What closing after a reset clears first (reset-close.ts wires the real ones). */
export type ResetCloseSteps = {
  /** The last shared file's cached copy (lib/save-file.ts `clearSharedFiles`). */
  clearSharedFiles: () => Promise<void>;
  /** The setup record (`loam.setup`), so setup never names or pre-fills the erased network. */
  clearSetupRecord: () => Promise<void>;
  /**
   * Every stored passphrase item (db-encryption.ts `clearStoredPassphrase`), above all a passphrase typed in
   * Encryption settings for the next start: left behind, it stays on a phone that was just reset and keys the
   * next passphrase network without asking.
   */
  clearStoredPassphrase: () => Promise<unknown>;
  /** The host WebView's own storage, which the page only purges if it heard the `wipe` frame. */
  deleteHostWebData: () => Promise<void>;
  closeApp: () => void;
};

/**
 * Close LOAM after a reset, once what it would otherwise leave on this phone until the next launch (or for
 * good) is gone: the share-sheet cache, the setup record, any stored passphrase and the host WebView's
 * storage. Best effort: a step that fails never keeps the app open, and the passphrase clear and the WebView
 * delete are each waited for at most `webDataTimeoutMs`, so a native call that never answers can't block the
 * close. Dependencies are
 * injected so the ordering is testable without them.
 */
export async function closeAfterReset(steps: ResetCloseSteps, webDataTimeoutMs: number): Promise<void> {
  for (const step of [steps.clearSharedFiles, steps.clearSetupRecord]) {
    try {
      await step();
    } catch {
      // best effort: the app closes either way
    }
  }
  try {
    // A keystore call that never answers can't hold the app open; a late removal still does its job.
    await awaitWithin(steps.clearStoredPassphrase(), webDataTimeoutMs);
  } catch {
    // best effort: the app closes either way
  }
  try {
    await awaitWithin(steps.deleteHostWebData(), webDataTimeoutMs);
  } catch {
    // best effort: the app closes either way
  }
  steps.closeApp();
}

/**
 * Which device-key clear main.js asked for with `loam-wipe-restart`:
 *   - 'live'   a running server was just reset (no payload). Its runtime can't restart in this process, so
 *              LOAM closes once the key is cleared;
 *   - 'resume' main.js found, at its own boot, a reset an earlier launch never finished (`{ resume: true }`).
 *              The runtime is fresh and boots on in this process once the key is cleared, and the setup
 *              screens have already run in this launch, so the setup record names the new network.
 */
export type WipeKeyClearKind = 'live' | 'resume';

/** The kind of a `loam-wipe-restart` payload: a resume only on an explicit `resume: true`. */
export function wipeRestartKind(payload: unknown): WipeKeyClearKind {
  return typeof payload === 'object' && payload !== null && (payload as { resume?: unknown }).resume === true
    ? 'resume'
    : 'live';
}

/** What {@link finishWipeKeyClear} runs (reset-close.ts wires the real ones). */
export type WipeKeyClearSteps = {
  /** The setup record (`loam.setup`). */
  clearSetupRecord: () => Promise<void>;
  /** Every stored passphrase item, including one typed for the next start (see {@link ResetCloseSteps}). */
  clearStoredPassphrase: () => Promise<unknown>;
  /** The last shared file's cached copy. */
  clearSharedFiles: () => Promise<void>;
  /** All of the host WebView's storage. */
  deleteHostWebData: () => Promise<void>;
  /** Clear the device key and, only on a verified clear, acknowledge `loam-wipe-complete`. */
  clearKeyAndAck: () => Promise<{ ok: boolean; error?: string }>;
  /** Clear what a reset leaves behind and close LOAM (`closeLoamAfterReset`). */
  closeLoam: () => Promise<void>;
};

/**
 * Finish a reset whose device key this app must clear, in the order its kind needs. Never rejects.
 *   - live: forget the setup record first, so it is gone even if a later step dies, then any stored
 *     passphrase (waited for at most `webDataTimeoutMs`), then clear the key; on a verified clear, close LOAM.
 *   - resume: delete the shared file and the WebView's storage first (waited for at most `webDataTimeoutMs`;
 *     the WebView has loaded nothing yet in this launch, so this can't race the new network's page), then any
 *     stored passphrase (the same bound), then clear the key. The setup record and the app stay: the boot carries on.
 * A failed clear is returned for the Retry screen, with no acknowledgement and no close.
 */
export async function finishWipeKeyClear(
  kind: WipeKeyClearKind,
  steps: WipeKeyClearSteps,
  webDataTimeoutMs: number,
): Promise<{ ok: boolean; error?: string }> {
  if (kind === 'live') {
    try {
      await steps.clearSetupRecord();
    } catch {
      // best effort: closing clears it again
    }
  } else {
    try {
      await steps.clearSharedFiles();
    } catch {
      // best effort: the key clear matters more
    }
    try {
      await awaitWithin(steps.deleteHostWebData(), webDataTimeoutMs);
    } catch {
      // best effort: the key clear matters more
    }
  }
  // Either kind: the reset erased the network a stored passphrase was for, and on a resume one typed for the
  // next start before the reset would otherwise key the new database unasked (the launcher asks for the key
  // only after this clear). Best effort, and waited for at most `webDataTimeoutMs`, so the key clear runs
  // even when the keystore never answers: the copy is a convenience, its removal reports nothing worth a
  // Retry, a late removal still does its job, and a live close tries it again.
  try {
    await awaitWithin(steps.clearStoredPassphrase(), webDataTimeoutMs);
  } catch {
    // best effort: the key clear matters more
  }
  let result: { ok: boolean; error?: string };
  try {
    result = await steps.clearKeyAndAck();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : undefined };
  }
  if (!result.ok) {
    return { ok: false, error: result.error };
  }
  if (kind === 'live') {
    await steps.closeLoam();
  }
  return { ok: true };
}

/**
 * Where the screen's device-key clear stands: `clearing` from the request until a resumed clear finishes (a
 * live one closes LOAM, so it stays `clearing`), `failed` while the Retry screen shows.
 */
export type WipeKeyClearState = 'idle' | 'clearing' | 'failed';

/** The state after a clear of `kind` answered `result`. */
export function wipeKeyClearStateAfter(kind: WipeKeyClearKind, result: { ok: boolean }): WipeKeyClearState {
  if (!result.ok) {
    return 'failed';
  }
  return kind === 'resume' ? 'idle' : 'clearing';
}

/**
 * Whether the re-bootstrap the web client's `loam-wipe` message schedules may run. It is for an in-process
 * reset; while a device-key clear is under way or has failed, the screen is closing LOAM or showing Retry,
 * and a re-bootstrap would only remount the WebView against a server that is gone.
 */
export function mayRebootstrapAfterWipe(state: WipeKeyClearState): boolean {
  return state === 'idle';
}

/** Where the host menu's reset screen (components/emergency-reset.tsx) stands. */
export type ResetScreenPhase = 'idle' | 'working' | 'key-clear' | 'incomplete' | 'failed';

/**
 * Whether a launcher boot error leaves the host screen in place because the reset screen reports it. The
 * server's kill switch posts a `kill_switch_wipe_*` code (kill-switch.ts `reportBootNotice`) before it answers
 * the reset run from the host menu, and the reset screen then says what happened, worded by whether the wipe
 * was journaled, with its own Close. So while the node is ready and that screen's reset is running or has
 * reported, the boot error screen must not replace it. The same codes during a boot (a resumed wipe), or
 * after a reset that never ran or got no answer (`failed`), still show the boot error screen.
 */
export function resetScreenReportsBootError(nodeReady: boolean, phase: ResetScreenPhase, code: string | undefined): boolean {
  return (
    nodeReady &&
    (phase === 'working' || phase === 'key-clear' || phase === 'incomplete') &&
    typeof code === 'string' &&
    code.startsWith('kill_switch_wipe_')
  );
}

/**
 * What the host screen does with a launcher status while the reset screen may be up: `holdBack` when the
 * reset screen reports it ({@link resetScreenReportsBootError}), and the boot error held back from now on.
 * A held error stays until a later `ready` (the node came back, so it no longer describes the node) or the
 * reset screen closes. The screen can close with LOAM still open only after a reset that never ran or got no
 * answer (`failed`; the timeout can pass after the server reported its error), and the node is then locked:
 * index.tsx applies the held error at that close, as it would have without the reset screen, so the host
 * isn't left on a ready view over a node that answers 503.
 */
export function noteStatusForResetScreen<T extends { status?: string; code?: string }>(
  held: T | undefined,
  payload: T,
  nodeReady: boolean,
  phase: ResetScreenPhase,
): { holdBack: boolean; held: T | undefined } {
  if (payload.status === 'error' && resetScreenReportsBootError(nodeReady, phase, payload.code)) {
    return { holdBack: true, held: payload };
  }
  return { holdBack: false, held: payload.status === 'ready' ? undefined : held };
}

/** Long enough for an encrypted wipe on a slow phone; the server answers as soon as it's done. */
const DEFAULT_TIMEOUT_MS = 30_000;

export function requestEmergencyReset(channel: BridgeChannel, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<EmergencyResetResult> {
  return new Promise((resolve) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let settled = false;

    const finish = (result: EmergencyResetResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      removeListener();
      resolve(result);
    };

    const onResult = (payload: unknown): void => {
      const result = payload as
        | {
            requestId?: unknown;
            ok?: unknown;
            complete?: unknown;
            keyClear?: unknown;
            journaled?: unknown;
            error?: unknown;
            errorCode?: unknown;
          }
        | undefined;
      if (!result || result.requestId !== requestId) {
        return;
      }
      finish(
        result.ok === true
          ? {
              ok: true,
              complete: result.complete === true,
              keyClear: result.keyClear === true,
              // Only an explicit false: an answer without it keeps the reopen-to-finish screen, as before.
              journaled: result.journaled !== false,
            }
          : { ok: false, error: hostErrorText(result) },
      );
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: hostNoResponseText() });
    }, timeoutMs);

    const removeListener = addOwnListener(channel, 'loam-emergency-reset-result', onResult);
    try {
      channel.post('loam-emergency-reset', { requestId });
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}
