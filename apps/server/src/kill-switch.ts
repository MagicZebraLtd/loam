// The Emergency Reset / kill switch: the single-flight wipe, its ephemeral-key rotation vs fixed-key
// launcher handoff, and the in-memory lockdown, over the shared AppContext.
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { AppContext } from "./app-context.js";
import { reportBootNotice } from "./boot-bridge.js";
import { configRowJson } from "./config.js";
import { makeAdminSetupCode } from "./identity.js";
import type { WipePhase } from "./store-lifecycle.js";

/**
 * The result of a kill-switch run — so the `/api/admin/kill-switch` and `/api/panic`
 * endpoints never report success on an INCOMPLETE wipe. `complete` is false when the wipe could not be
 * finished this run (deletion incomplete/unverifiable → 503-locked, finished by the next boot); `phase`
 * carries the durable wipe phase whenever the wipe journal is on disk. `journaled` says whether the wipe
 * journal is on disk as the run returns: on an incomplete wipe, true means a restart finishes it and false
 * means the journal could not be written, so a restart serves whatever survived and the reset must be fired
 * again; an in-process wipe that completed has already cleared it (false), while a launcher handoff leaves it
 * for the launcher. `keyClearRequested` is true when the launcher
 * was asked to clear the device key and restart (`loam-wipe-restart`): the wipe isn't over until it has, so
 * the host app must not close itself before that clear is verified.
 */
export type KillSwitchResult = { complete: boolean; journaled: boolean; phase?: WipePhase; keyClearRequested?: boolean };

/** Build the kill-switch layer over the app context: `executeKillSwitch` (single-flight) and its body. */
export function createKillSwitch(ctx: AppContext) {
  /**
   * Execute the kill switch: wipe all persisted and in-memory data (messages, users, channels,
   * sessions, avatar files), signal connected clients to purge their local caches, close their
   * sockets, and re-seed the node's defaults so it comes back factory-fresh. Config (including the
   * kill-switch settings themselves) survives — the wipe destroys data, not settings.
   *
   * Exception (docs/02): a `persistent`/`passphrase`-encrypted node has a FIXED key this
   * process can't replace in-process, so it deletes the ciphertext and hands off to the RN launcher
   * to clear the Keystore key and restart instead of recreating the database under the same key —
   * see the branch at the top of {@link executeKillSwitchBody}.
   */
  async function executeKillSwitch(): Promise<KillSwitchResult> {
    // SINGLE-FLIGHT: two concurrent callers (the admin kill-switch endpoint + the panic
    // token, or two same-tick requests that both cleared the 503 gate before the first raised it) must NOT
    // each run a wipe — a second `store.close()`/delete/reopen racing the first is destructive. Reuse the
    // in-flight attempt so every concurrent caller observes the SAME single wipe's outcome.
    if (ctx.wipeInFlight) {
      return ctx.wipeInFlight;
    }
    // Invalidate any in-flight sync round up front (before the first await here): a pull that resumes
    // after this point will see the changed generation and bail instead of writing peer data back
    // onto the store we're about to wipe (docs/15). `wipeInProgress` additionally blocks a
    // pass that hasn't started yet — cleared in the `finally` below so it can't get stuck set on error.
    ctx.wipeGeneration += 1;
    ctx.wipeInProgress = true;

    const attempt = executeKillSwitchBody().finally(() => {
      ctx.wipeInProgress = false;
      ctx.wipeInFlight = undefined;
    });
    ctx.wipeInFlight = attempt;
    ctx.latestWipe = attempt;
    return attempt;
  }

  /** Tell the Android launcher a reset has begun (`globalThis.__loamHostReset`, main.js), so it clears the host
   *  phone's message notifications. Absent on every other node; never throws into the wipe. */
  function notifyHostOfReset(): void {
    try {
      (globalThis as { __loamHostReset?: () => void }).__loamHostReset?.();
    } catch (error) {
      ctx.server.log.warn({ err: error }, "Couldn't tell the host phone to clear its message notifications");
    }
  }

  /**
   * A reset turned sync off in memory and the database doesn't say so yet. Kept across attempts: one that
   * fails part-way can be run again in this process, when sync already reads as off.
   */
  let syncPauseUnstored = false;

  /**
   * The saved settings (the `config` row) a plaintext reset took out of the database files it deleted and has
   * not yet made durable in the new one. Until it has, this is the only copy when no wipe journal could be
   * written: a later attempt in this process writes it back instead of reading the row-less new database.
   */
  let configRowAwaitingRestore: string | undefined;

  /**
   * Turn sync off for the reset, keeping the peers and the token (docs/02, docs/11). A linked network still
   * holds every public post this node had, and once the wipe has emptied the tombstones, the imported-record
   * provenance and the users, nothing here would refuse them: the next round would hand them back, with their
   * authors and pictures, within one interval. The live config changes in memory here; each branch persists it
   * (the plaintext and in-process ones in the database, the restarting ones through the sanitized snapshot).
   * The durable note it leaves is what the admin Sync panel and every later boot report, until an admin turns
   * sync on again.
   */
  function pauseSyncForReset(): void {
    const sync = ctx.appConfig.sync;
    if (!sync.enabled) {
      return;
    }
    syncPauseUnstored = true;
    ctx.appConfig = ctx.lifecycle.withSyncPausedByReset(ctx.appConfig);
    if (!ctx.lifecycle.noteSyncPausedByReset(sync.token !== undefined)) {
      ctx.server.log.warn("Kill switch: could not record that the reset turned sync off; the admin Sync panel won't say why");
    }
    ctx.server.log.warn(
      "Kill switch: sync turned off (peers kept), so the linked networks can't hand the wiped public posts back. " +
        "They keep their own copies; turn sync on again from the admin Sync panel when you choose.",
    );
  }

  /** The actual kill-switch work, split out so {@link executeKillSwitch} can guarantee `wipeInProgress`
   *  is cleared via `finally` regardless of how this returns. */
  async function executeKillSwitchBody(): Promise<KillSwitchResult> {
    // Retire every invite code already shown (on a screen, in a photo of one), whatever branch follows.
    ctx.invites.rotate();
    // And every "Link a node" code shown: a photo of one must not link a node to the fresh network.
    ctx.linkCodes.clear();
    ctx.adminClaimCodes.clear();
    // The host phone's person is about to be erased; its WebView presents the host token again as the new one.
    ctx.hostDeviceUserId = undefined;
    // And its message notifications (their text is this network's content) go now, through the launcher,
    // whoever ran the reset: the host's WebView may be suspended or offline and never hear the `wipe` event.
    // With them goes the record of which messages they showed, so nothing from before the reset is taken back later.
    ctx.forgetHostNotices();
    notifyHostOfReset();
    // Sync goes off before anything is deleted, in every branch below (they persist the paused config or carry
    // it in the wipe journal): the wipe empties the tombstones and provenance that would refuse a re-import.
    pauseSyncForReset();
    // Whether this run committed the `{ phase: "delete-pending", config }` wipe journal to disk. EVERY branch
    // writes it before its first destructive step, so a `wipeAll()` or reopen that throws can never leave the
    // node locked in memory only, with the next boot serving the original messages. It decides what an
    // incomplete-wipe notice may promise about a restart, and whether the result carries the durable phase.
    let journaled = false;
    // Whether the journal may be on disk and is this function's to clear once the in-process wipe is done:
    // true for the ephemeral and plaintext branches whatever their write reported (a write whose folder sync
    // failed can still have put the file in place), cleared in the shared tail after the fresh store is
    // loaded; the hooked fixed-key branch leaves it for the launcher, the no-hook one clears it itself.
    let journalToClear = false;

    /** The closing sentence of every incomplete-wipe notice: what a restart does, which depends on whether
     *  the wipe journal reached disk. With it, the boot-time resume deletes everything before serving. */
    function restartAdvice(): string {
      return journaled
        ? "The node is locked down (503); restart it to finish the wipe (the wipe journal makes the next boot " +
            "delete everything before it serves)."
        : "The node is locked down (503); the wipe journal could not be written beforehand, so a restart will NOT " +
            "finish the wipe: restart the node and fire the Emergency Reset again.";
    }

    /** An incomplete result that reports the durable phase only when the journal really is on disk. */
    function incompleteResult(): KillSwitchResult {
      return journaled ? { complete: false, journaled, phase: "delete-pending" } : { complete: false, journaled };
    }

    /**
     * Synchronous in-memory lockdown: 503 gate on, every in-memory mirror and credential map emptied, clients
     * told to purge (before their sockets close, or the broadcast would reach no one), sockets closed. Every
     * branch runs it first, before its first durable write or await, so a request admitted before the reset
     * that reaches a handler while it runs finds no user, session or content to act on or write back.
     * `appConfig` is deliberately left intact: it rides in the wipe journal and the fresh store.
     */
    function lockDownInMemory(): void {
      ctx.awaitingWipeRestart = true;
      ctx.data = { users: [], channels: [], messages: [] };
      ctx.attachmentOwners.clear();
      // Each entry ties a person to a message they sent.
      ctx.clientMessageIds.clear();
      ctx.sessions.clear();
      ctx.identityTokens.clear();
      ctx.claimAttempts.clear();
      ctx.panicAttempts.clear();
      ctx.transportSessions.clear();
      ctx.sync.forgetPeerState();
      ctx.mesh.forget();
      ctx.broadcast({ type: "wipe" });
      for (const { socket } of ctx.sockets) {
        socket.close();
      }
      ctx.sockets.clear();
      for (const pending of [...ctx.pendingSockets]) {
        pending.close();
      }
    }

    /** The lockdown for an INCOMPLETE wipe, then the distinct incomplete notice, so nothing stale is served
     *  while the node is stuck. Used by every fail-closed path after the lockdown that opened the reset. */
    function lockDownAndReportIncomplete(message: string): KillSwitchResult {
      lockDownInMemory();
      ctx.server.log.error(message);
      reportBootNotice(message, "kill_switch_wipe_incomplete");
      return incompleteResult();
    }

    // Raise the 503 lockdown gate SYNCHRONOUSLY, before ANY branch or await, for EVERY wipe path. A request
    // that arrives while the wipe runs is refused in `onRequest`; one admitted before it is refused in
    // `preHandler`, which also compares the wipe generation it was admitted under. The gate
    // covers the whole wipe; it is LIFTED
    // again (`awaitingWipeRestart = false`) only on the in-process SUCCESS return once `loadData()` has
    // repopulated `data` from the fresh empty DB. The hooked fixed-key branch returns with the gate still
    // raised (it hands off to a launcher restart), and every fail-closed path stays 503-locked.
    ctx.awaitingWipeRestart = true;

    // Every branch below runs inside one guard: a throw from a store call (`wipeAll`, the post-delete reopen,
    // `loadData`) or from the filesystem must not escape as a 500 that leaves the gate raised, nothing reset in
    // memory and no client told to purge. It is reported like every other incomplete wipe (503-locked, the
    // `wipe` event broadcast, sockets closed), so the route answers honestly and a reopen retries.
    try {
      // The in-memory lockdown runs FIRST, in every branch, before any durable write or await. The in-process
      // branches used to empty the mirror only in the shared tail, after their first await: a request whose
      // body arrived in that gap still found its user and session, and its write landed in the fresh store.
      lockDownInMemory();

      // A `persistent`/`passphrase` key is FIXED (Keystore-held on Android, config-held on desktop) —
      // this process has no way to mint a new one. Recreating the encrypted DB in-process (as the
      // ephemeral/off branches below do) would just re-key the fresh database under the SAME key that
      // the wipe is supposed to be discarding, defeating the whole point. Instead:
      // delete the ciphertext, hand off to the RN launcher (which clears the Keystore key and restarts
      // the embedded runtime), and STOP — the store is now closed, so nothing below this branch may
      // touch it again (a fresh key only exists once the NEXT boot resolves one).
      const fixedKeyMode = ctx.options.dbEncryptionMode === "persistent" || ctx.options.dbEncryptionMode === "passphrase";

      if (ctx.dbState.encryptionEnabled && fixedKeyMode) {
        const hook = ctx.lifecycle.wipeRestartHook();

        if (hook) {
          // This branch hands off to a launcher restart and never reloads; the lockdown at the top of the guard
          // has already emptied the mirror. `appConfig` rides in the wipe journal just below and reaches
          // config.json before the `key-clear-ready` journal and the hook.
          //
          // Commit the wipe INTENT and the effective CONFIG together, atomically, as the FIRST durable action:
          // the wipe journal `{ phase: "delete-pending", config }`. A SIGKILL after this single write leaves BOTH
          // on disk, so a boot-time resume can restore config.json from the snapshot before it clears the
          // journal; a kill BEFORE it destroys nothing (no journal → wipe forgotten, but nothing lost). Config
          // can't revert on a crash because it rides with the intent, not in a separate later write. A `false`
          // does NOT abort the wipe (confidentiality-first): deletion still runs; the only residual is the
          // degraded-FS compound case.
          const sanitized = ctx.lifecycle.sanitizeConfigForRestart(ctx.appConfig);
          journaled = ctx.lifecycle.writeWipeJournal("delete-pending", sanitized);
          if (!journaled) {
            ctx.server.log.error(
              "KILL SWITCH NOTICE: could NOT durably write the wipe journal (intent + config) before this fixed-key " +
                "wipe — proceeding with deletion regardless (confidentiality-first), but a crash mid-deletion could " +
                "then forget the wipe and admin config may revert; reopen promptly.",
            );
          }

          // Close the store so its files can be deleted, then delete + PROVE-gone the FULL inventory (DB + media)
          // DURABLY (fail closed on any survivor/unverifiable path). Only after that may the key-clear be signaled.
          ctx.store.close();
          const deletion = ctx.lifecycle.deleteAndVerifyAllWipeArtifactsDurable();
          if (!deletion.ok) {
            // Stay 503-locked at `delete-pending`; the resume re-runs deletion. The journal (with config) is
            // intact, so config is safe regardless.
            const remaining = [...deletion.survivors, ...deletion.errors].join(", ");
            const message =
              `KILL SWITCH NOTICE: some persisted data could not be deleted and VERIFIED gone (${remaining}). ` +
              "The launcher was NOT signaled, to avoid clearing the device key while recoverable ciphertext " +
              `survives. ${restartAdvice()}`;
            ctx.server.log.error(message);
            reportBootNotice(message, "kill_switch_wipe_incomplete");
            return incompleteResult();
          }

          // Persist config.json from the snapshot NOW, and gate the launcher handoff on it:
          // the launcher clears the journal after its key-clear, and the fresh server boot then reads config.json
          // (the journal is gone), so config.json MUST be current before we ever signal. If it can't be written,
          // do NOT signal — stay 503-locked at `delete-pending` (the journal retains the config); a resume
          // persists config.json from the journal and re-advances. The DB is already deleted (confidentiality
          // preserved), config is never lost — both invariants hold.
          if (!ctx.lifecycle.persistConfigForRestart(sanitized)) {
            const message =
              "KILL SWITCH NOTICE: the database was deleted and VERIFIED gone, but config.json could NOT be " +
              "durably persisted — refusing to signal the launcher (its key-clear would clear the journal before " +
              "config could be recovered). The node is locked down (503); reopen it — the resume restores config " +
              "from the wipe journal and completes the handoff.";
            ctx.server.log.error(message);
            reportBootNotice(message, "kill_switch_wipe_incomplete");
            return incompleteResult();
          }

          // Every artifact + media path is PROVEN gone and config.json is current. Advance to `key-clear-ready`
          // DURABLY (carrying the config snapshot), THEN hand off to the launcher.
          const phaseReady = ctx.lifecycle.writeWipeJournal("key-clear-ready", sanitized);
          try {
            hook();
          } catch (error) {
            ctx.server.log.error(error, "Kill switch: failed to signal the RN launcher for the wipe-restart handoff");
          }

          if (phaseReady) {
            ctx.server.log.warn(
              "Kill switch: persistent/passphrase-encrypted database and media deleted and VERIFIED gone; config " +
                "persisted; a device-key-clear-and-restart was REQUESTED from the launcher (durable `key-clear-ready` " +
                "journal written) — the key rotation is only confirmed once the launcher acknowledges it cleared the key.",
            );
            return { complete: true, journaled: true, phase: "key-clear-ready", keyClearRequested: true };
          }

          // Data is unrecoverable, config.json is current, and the launcher was signaled, but the `key-clear-ready`
          // journal could not be written durably. A next boot re-reads the (still-`delete-pending`) journal,
          // re-verifies deletion (idempotent), re-persists config, and re-signals — so recovery converges.
          const noMarkerMessage =
            "KILL SWITCH NOTICE: all data was deleted and VERIFIED gone, config persisted, and a device-key-clear-" +
            "and-restart was REQUESTED, but the durable `key-clear-ready` journal could not be written — if the " +
            "key-clear is interrupted, reopen the node to finish clearing the (now-unused) device key.";
          ctx.server.log.warn(noMarkerMessage);
          reportBootNotice(noMarkerMessage, "kill_switch_wipe_no_marker");
          return { complete: true, journaled, phase: "delete-pending", keyClearRequested: true };
        }

        // No launcher hook available (desktop/Pi/CI — not the Android host): there is nowhere to get a NEW key
        // from in-process. Fall through to the durable no-hook fixed-key wipe below (full-inventory delete +
        // durable phase clear + recreate under the SAME key) rather than bricking the wipe entirely; the key
        // cannot be rotated without a launcher (documented limitation, docs/02). (When a hook IS present the
        // block above always returns after the launcher handoff.)
        ctx.server.log.warn(
          "Kill switch: this node uses a fixed (persistent/passphrase) encryption key, but no launcher " +
            "restart hook is installed, so the key cannot be rotated in-process. Performing a full durable " +
            "wipe and recreating the database under the SAME key (documented limitation, docs/02).",
        );
      }

      if (ctx.dbState.encryptionEnabled && fixedKeyMode) {
        // NO-LAUNCHER fixed-key wipe (desktop persistent/passphrase — the hooked Android path returned above):
        // can't rotate a fixed key in-process, so delete + recreate under the SAME key (documented limitation,
        // docs/02). Order: (1) journal `{ delete-pending, config }` atomically FIRST (intent + config together),
        // so a boot-time resume that deletes the DB still has current config; (2) delete + prove the FULL
        // inventory (DB + media) gone DURABLY while the store is closed; (3) persist config.json; (4) durably
        // CLEAR the journal BEFORE opening the fresh store. Steps 2-4 fail closed (503), so a resurrected phase
        // can never delete a freshly opened DB (incl. post-wipe data written since a "success" response) and a
        // crash can't forget still-pending media deletion. Confidentiality-first: a failed journal write does
        // NOT abort the wipe.
        const sanitized = ctx.lifecycle.sanitizeConfigForRestart(ctx.appConfig);
        journaled = ctx.lifecycle.writeWipeJournal("delete-pending", sanitized);
        if (!journaled) {
          ctx.server.log.error(
            "Kill switch (no-hook fixed key): could NOT durably write the wipe journal (intent + config) before " +
              "deletion; if deletion also fails, a restart cannot finish the wipe. Reopen promptly.",
          );
        }
        ctx.store.close();
        // Full inventory (every DB artifact + user media) + proof of absence + parent-dir fsync, fail closed.
        const deletion = ctx.lifecycle.deleteAndVerifyAllWipeArtifactsDurable();
        if (!deletion.ok) {
          const remaining = [...deletion.survivors, ...deletion.errors].join(", ");
          return lockDownAndReportIncomplete(
            `KILL SWITCH NOTICE (no-hook fixed key): could not delete and VERIFY every artifact + media gone durably ` +
              `(${remaining}); refusing to reopen while recoverable data may remain. ${restartAdvice()}`,
          );
        }
        // Persist config.json from the snapshot BEFORE clearing the journal: the journal carries the only
        // durable config copy until config.json lands, so if this fails, do NOT clear (a clear would lose it) —
        // stay 503-locked; the resume restores config.json from the journal and re-clears.
        if (!ctx.lifecycle.persistConfigForRestart(sanitized)) {
          return lockDownAndReportIncomplete(
            "KILL SWITCH NOTICE (no-hook fixed key): the database was deleted, but config.json could NOT be durably " +
              "persisted — refusing to clear the wipe journal (its config snapshot is the only durable copy) or open a " +
              "fresh DB. The node is locked down (503); reopen it — the resume restores config from the journal.",
          );
        }
        // DURABLY clear the journal BEFORE opening the fresh store. If the clear can't be made durable, do
        // NOT open a fresh DB: a power-loss-resurrected `delete-pending` would re-wipe it on the next boot. Stay
        // 503-locked; a restart's resume re-runs the (idempotent) deletion and re-clears. (config.json is already
        // current from the step above, so a resume also has config.)
        if (!ctx.lifecycle.clearWipePhase()) {
          return lockDownAndReportIncomplete(
            "KILL SWITCH NOTICE (no-hook fixed key): the full wipe completed but the durable phase clear could not be " +
              `confirmed; refusing to open a fresh database (a resurrected phase would re-wipe it). ${restartAdvice()}`,
          );
        }
        // The journal is gone, so a failure from here on can't promise that a restart finishes the wipe.
        journaled = false;
        ctx.store = ctx.lifecycle.openLoamStore();
        // The wipe destroys data, not settings; the fresh encrypted DB starts with an empty config table, so
        // re-persist the effective config into it — the FULL config, sync token included: the DB row is
        // encrypted under the same fixed key as before, and on the next boot it overrides config.json, so
        // storing the sanitized copy here would silently drop the token. Only the
        // plaintext config.json above (the crash-recovery copy) has the bearer secret blanked.
        ctx.store.setConfigValue("config", configRowJson(ctx.appConfig));
      } else if (ctx.dbState.encryptionEnabled) {
        // Ephemeral (RAM-only key): rotate the key and recreate. A cryptographic wipe destroys the ciphertext,
        // stronger than a logical DELETE (docs/02). Media is deleted in the shared tail below. Both entry points
        // (server.ts, embedded.ts) report a real key with no declared mode as `passphrase`, so only an embedder
        // calling `buildApp` directly with a key and no mode lands here with a fixed key; that key is never
        // rotated (`ephemeralDbKey` guards it) and the database is recreated under it.
        //
        // Journal the wipe INTENT (with the sanitized config snapshot) durably FIRST, as the fixed-key branches
        // do. An ephemeral key is regenerated on restart, so a surviving file is unreadable regardless, but a
        // throw partway (the close, the reopen, the reload) must not leave this branch 503-locked in memory only:
        // under a legacy fixed key the next boot would serve the original messages, and under any key the media
        // and the admin's config edits (the DB row) could be lost. With the journal on disk the boot-time resume
        // deletes every artifact and restores config.json before anything is served. Confidentiality-first: a
        // failed write does NOT abort the wipe (the notices then say a restart will not finish it).
        journaled = ctx.lifecycle.writeWipeJournal("delete-pending", ctx.lifecycle.sanitizeConfigForRestart(ctx.appConfig));
        // Cleared in the tail even when the write reported failure: the file can be in place with only the
        // folder sync failed, and left behind it would make the next start delete the new database.
        journalToClear = true;
        if (!journaled) {
          ctx.server.log.error(
            "Kill switch (ephemeral key): could NOT durably write the wipe journal (intent + config) before the " +
              "cryptographic wipe; proceeding regardless (confidentiality-first), but if the wipe fails partway a " +
              "restart will not finish it.",
          );
        }
        ctx.store.close();
        const deletion = ctx.lifecycle.deleteAndVerifyDbArtifacts();
        if (!deletion.ok) {
          const remaining = [...deletion.survivors, ...deletion.errors].join(", ");
          return lockDownAndReportIncomplete(
            `KILL SWITCH NOTICE: the cryptographic wipe could not delete and VERIFY every DB artifact (${remaining}); ` +
              `refusing to rotate the key / reopen while recoverable ciphertext may remain. ${restartAdvice()}`,
          );
        }
        // A preserve-recovery snapshot (`.loam-recovery-*`) holds an older DB set + plaintext media moved aside
        // by a start-fresh, outside the live DB, so the delete above never touches it. Same fail-closed rule.
        const snapshots = ctx.lifecycle.deleteAndVerifyRecoverySnapshots();
        if (!snapshots.ok) {
          const remaining = [...snapshots.survivors, ...snapshots.errors].join(", ");
          return lockDownAndReportIncomplete(
            `KILL SWITCH NOTICE: could not delete and VERIFY every recovery snapshot gone (${remaining}); refusing ` +
              `to reopen while recoverable data may remain. ${restartAdvice()}`,
          );
        }
        if (ctx.lifecycle.ephemeralDbKey) {
          // Drop the old key by overwriting the reference; a fresh random key encrypts the new DB.
          // (Node strings can't be reliably zeroed in RAM — documented as a known limitation.)
          ctx.dbState.dbKey = randomBytes(32).toString("hex");
        }
        ctx.store = ctx.lifecycle.openLoamStore();
        ctx.store.setConfigValue("config", configRowJson(ctx.appConfig));
      } else {
        // Best-effort logical wipe (no encryption): DELETE leaves recoverable pages on flash. See docs.
        //
        // Journal the wipe INTENT (with the sanitized config snapshot) durably FIRST, as the fixed-key branches
        // do. This branch has no launcher handoff; without a journal a `wipeAll()` that threw (a full disk, an
        // I/O error) would leave the node 503-locked in memory only, and the next boot would serve the original
        // messages with a 200. With the journal on disk the boot-time resume deletes the database files and the
        // media (an equivalent, simpler wipe for a plaintext node), restores config.json from the snapshot and
        // re-seeds before anything is served; the journal is cleared in the shared tail once the in-process wipe
        // is done. Confidentiality-first: a failed write does NOT abort the wipe (the notices then say a restart
        // will not finish it).
        journaled = ctx.lifecycle.writeWipeJournal("delete-pending", ctx.lifecycle.sanitizeConfigForRestart(ctx.appConfig));
        // Cleared in the tail even when the write reported failure: the file can be in place with only the
        // folder sync failed, and left behind it would make the next start delete the new database (the file
        // deletion fallback below doesn't remove it either).
        journalToClear = true;
        if (!journaled) {
          ctx.server.log.error(
            "Kill switch (plaintext): could NOT durably write the wipe journal (intent + config) before the logical " +
              "wipe; proceeding regardless (confidentiality-first), but if the wipe fails partway a restart will not " +
              "finish it.",
          );
        }
        // A row an earlier attempt could not make durable in the new database comes first: that database has no
        // row (and its store may be closed, so it isn't asked).
        const heldRow = configRowAwaitingRestore;
        const storedConfig = heldRow ?? ctx.store.getConfigValue("config");
        // The row to keep: only `sync.enabled` is written, into whatever the row holds. A node that never saved
        // its settings has no row and reads config.json at every start; storing the whole running config there
        // would make every later edit to that file a no-op (the row wins), so it gets the pause alone, and a
        // second reset leaves that small row small.
        const configRowToKeep = syncPauseUnstored ? configRowWithSyncOff(storedConfig) : storedConfig;
        try {
          ctx.store.wipeAll();
          // wipeAll keeps the `config` row, which still has sync on: store the pause (pauseSyncForReset) in the
          // same file before the checkpoint below makes both durable. A held row goes back the same way.
          if ((syncPauseUnstored || heldRow !== undefined) && configRowToKeep !== undefined) {
            ctx.store.setConfigValue("config", configRowToKeep);
            syncPauseUnstored = false;
          }
          // `secure_delete` zeroed what wipeAll just deleted, but pages an older build freed without it (rows
          // deleted before this node was upgraded) still hold their content until reused. VACUUM rewrites the
          // file from the live rows alone, so none of those pages survive the checkpoint below either.
          ctx.store.vacuum();
          // Make the deletion durable before anything can clear the journal. The store runs WAL with
          // `synchronous = NORMAL`, so `wipeAll()` committed into the write-ahead log without an fsync, while
          // `clearWipePhase()` below removes the journal durably: a power cut in between could roll the deletion
          // back after its only recovery record was gone, and the next boot would serve the old rows from
          // `loam.db`. The checkpoint folds the WAL into `loam.db` and syncs it; one that comes back busy or
          // partial throws, and the guard below then reports an incomplete wipe with the journal still on disk.
          ctx.store.checkpoint();
          configRowAwaitingRestore = undefined;
        } catch (logicalWipeError) {
          // With the journal on disk the next boot finishes this wipe before it serves, as the guard below says.
          if (journaled) {
            throw logicalWipeError;
          }
          // No journal and no logical wipe: a FULL DISK does both, since deleting rows needs room in the
          // write-ahead log and the journal needs room for its file. A restart would serve every message again,
          // and a second reset would fail the same way, so on a full disk the reset could never work. Delete the
          // database files instead, which needs no room and gives some back. It is the wipe the boot-time resume
          // runs from a journal, and the one the fixed-key branches run: fail closed on any file that can't be
          // proven gone durably, then a fresh database with the config row put back.
          ctx.server.log.error(
            logicalWipeError,
            "Kill switch (plaintext): the logical wipe failed with no wipe journal on disk; deleting the database files instead",
          );
          try {
            ctx.store.close();
          } catch (closeError) {
            ctx.server.log.warn(closeError, "Kill switch (plaintext): closing the store before deleting its files failed");
          }
          // The whole inventory (database files, media, recovery snapshots), with the folder synced: no journal
          // exists to finish this wipe at the next start, so an unlink a power cut rolled back would put the old
          // `loam.db` back and the next boot would serve it.
          const deletion = ctx.lifecycle.deleteAndVerifyAllWipeArtifactsDurable();
          if (!deletion.ok) {
            const remaining = [...deletion.survivors, ...deletion.errors].join(", ");
            return lockDownAndReportIncomplete(
              `KILL SWITCH NOTICE: the logical wipe failed and the database files could not be deleted and VERIFIED ` +
                `gone durably (${remaining}). ${restartAdvice()}`,
            );
          }
          // The deletion gave room back: record the reset now. From here to the checkpoint below the saved
          // settings exist only in memory, and with the journal on disk a failure in that stretch is one the next
          // boot finishes, restoring them from the journal's snapshot into config.json (all but the sync token and
          // the chat service key, which no journal holds: sanitizeConfigForRestart). The tail clears it.
          journaled = ctx.lifecycle.writeWipeJournal("delete-pending", ctx.lifecycle.sanitizeConfigForRestart(ctx.appConfig));
          if (!journaled) {
            ctx.server.log.error(
              "Kill switch (plaintext): the database files are deleted and the wipe journal still could not be " +
                "written; until the new database holds them, the saved settings exist only in memory.",
            );
          }
          // Kept across attempts until the new database holds it durably: a second reset in this process would
          // otherwise read that database's empty config table and drop the settings for good.
          if (configRowToKeep !== undefined) {
            configRowAwaitingRestore = configRowToKeep;
          }
          try {
            ctx.store = ctx.lifecycle.openLoamStore();
            if (configRowToKeep !== undefined) {
              ctx.store.setConfigValue("config", configRowToKeep);
            }
            syncPauseUnstored = false;
            // The row just written is the only copy of the saved settings left, and the store commits without a
            // sync: fold it into the file before the reset is reported done.
            ctx.store.checkpoint();
          } catch (prepareError) {
            ctx.server.log.error(prepareError, "Kill switch (plaintext): the new database could not be prepared");
            const detail = prepareError instanceof Error ? prepareError.message : String(prepareError);
            // What a restart does depends on what is left to lose: with the journal, nothing; without it, the
            // saved settings when there were any (a node set up by config.json alone has none in the database).
            let closing = restartAdvice();
            if (!journaled) {
              closing =
                configRowAwaitingRestore === undefined
                  ? "The node is locked down (503); restart it to start on a new database (its settings come from " +
                    "config.json, which is untouched)."
                  : "The node is locked down (503). The wipe journal could not be written, so the saved settings " +
                    "are held in memory only and a restart reads config.json alone: once there is room on the disk, " +
                    "fire the Emergency Reset again from the host's own screen before restarting, and it stores them.";
            }
            return lockDownAndReportIncomplete(
              `KILL SWITCH NOTICE: the old database files are deleted, but the new database could not be prepared ` +
                `(${detail}). ${closing}`,
            );
          }
          configRowAwaitingRestore = undefined;
        }
        // wipeAll keeps the live plaintext DB open (and its config), but stale
        // migration/recovery artifacts from a PRIOR encrypted era — the legacy-key `.premigration` snapshot
        // (still-readable ciphertext!), its sidecars, a leftover `-journal`, and `*.unreadable-<ts>`
        // renames — are NOT part of that open DB and must still be removed. Skip only the three live WAL
        // files the open store owns.
        const liveFiles = new Set([ctx.lifecycle.dbPath, `${ctx.lifecycle.dbPath}-wal`, `${ctx.lifecycle.dbPath}-shm`]);
        for (const file of ctx.lifecycle.dbArtifactPaths()) {
          if (liveFiles.has(file)) {
            continue;
          }
          try {
            rmSync(file, { force: true });
          } catch {
            // Fall through to the existence check — a delete failure is surfaced there, not swallowed here.
          }
          // Verify + WARN on any survivor, consistent with the
          // encrypted paths above. This is a documented non-secure LOGICAL wipe (no fail-closed), but a
          // stale `.premigration` here is still-readable legacy-key ciphertext — a silent failure that left
          // it behind must at least get operator notice rather than vanishing without a trace.
          if (existsSync(file)) {
            ctx.server.log.warn(
              `KILL SWITCH NOTICE: a stale DB artifact could not be deleted during the logical wipe (${file}) — ` +
                "recoverable ciphertext from a prior encrypted era may remain on disk; remove it manually.",
            );
          }
        }
        // Preserve-recovery snapshots (`.loam-recovery-*`: an older DB set + plaintext media moved aside by a
        // start-fresh) and their anchor must go too — best-effort like the rest of this logical wipe, but loud.
        const snapshots = ctx.lifecycle.deleteAndVerifyRecoverySnapshots();
        if (!snapshots.ok) {
          ctx.server.log.warn(
            `KILL SWITCH NOTICE: a recovery snapshot could not be deleted during the logical wipe (${[
              ...snapshots.survivors,
              ...snapshots.errors,
            ].join(", ")}) — remove it manually.`,
          );
        }
      }

      await rm(ctx.avatarsDir, { recursive: true, force: true });
      await rm(ctx.attachmentsDir, { recursive: true, force: true });
      // Diagnostics files the host's terminal UI wrote into the data folder (they hold no names, messages or
      // addresses, but do say when the node had trouble): a reset leaves nothing of the old network behind.
      for (const name of await readdir(ctx.dataDir).catch(() => [] as string[])) {
        if (/^loam-diagnostics-[\w.-]+\.txt$/.test(name)) {
          await rm(join(ctx.dataDir, name), { force: true }).catch(() => undefined);
        }
      }
      // The lockdown ran before the awaits above; clear again for anything a handler already under way added.
      ctx.attachmentOwners.clear();
      ctx.clientMessageIds.clear();
      ctx.sessions.clear();
      // Drop every secure identity token (docs/20): the DB rows are gone (wipeAll / encrypted file delete),
      // so clear the in-memory mirror too — no wiped identity can be resumed after an emergency reset.
      ctx.identityTokens.clear();
      ctx.claimAttempts.clear();
      ctx.panicAttempts.clear();

      ctx.broadcast({ type: "wipe" });

      for (const { socket } of ctx.sockets) {
        socket.close();
      }

      ctx.sockets.clear();
      // Close any sockets still mid key-confirmation (docs/20 §7) — they never entered `sockets`, so the
      // loop above misses them; without this a socket could complete its proof after the wipe.
      for (const pending of [...ctx.pendingSockets]) {
        pending.close();
      }

      ctx.data = { users: [], channels: [], messages: [] };
      ctx.loadData();
      // The ephemeral and plaintext branches journaled their intent above; every destructive step is done and the
      // fresh store is loaded, so record the wipe as finished DURABLY before the node serves again (the 503 gate
      // is still up, so nothing has been written to the fresh store on anyone's behalf). If the clear can't be
      // made durable, stay locked: a resurrected `delete-pending` would otherwise re-wipe a database that has
      // taken new messages by then, and a restart's resume re-runs the (idempotent) deletion and re-clears.
      // The deletion itself is durable by now: the plaintext branch checkpointed it into `loam.db`, and the
      // ephemeral branch unlinked files in the data directory whose fsync is what makes this clear durable.
      if (journalToClear && !ctx.lifecycle.clearWipePhase()) {
        return lockDownAndReportIncomplete(
          "KILL SWITCH NOTICE: the wipe completed, but the wipe journal could not be durably cleared, so the node " +
            `cannot record it as finished. ${restartAdvice()}`,
        );
      }
      if (journalToClear) {
        // Cleared: a failure from here on can't promise that a restart finishes the wipe.
        journaled = false;
      }
      // Rotate the transport keypair + drop all live sessions: the old join QR stops working and no
      // captured session key survives the wipe (docs/08). Every branch has already removed the stored key
      // (`wipeAll` deletes its row, the others delete the file), so the checkpointed file holds none; rotate
      // explicitly anyway, so a fresh key and an empty session map never depend on what loadData found.
      ctx.rotateTransportIdentity();
      // Drop cached puller-side sessions to peers, and the per-peer refusal/downgrade memory (it names message
      // ids) — RAM hygiene during an emergency wipe (docs/08).
      ctx.sync.forgetPeerState();

      if (ctx.effectiveAdminBootstrap() === "setupCode") {
        ctx.adminSetupCode = makeAdminSetupCode();
        ctx.server.log.info(`Admin setup code (single use): ${ctx.adminSetupCode}`);
      }

      ctx.server.log.warn("Kill switch executed: all data wiped, defaults re-seeded");
      // These branches (ephemeral rotation, same-key fallback, plaintext logical wipe) complete the wipe
      // in-process and re-seed a usable node — no launcher handoff is pending, so the wipe is complete. The
      // in-memory mirror is now the fresh empty DB (loadData above), so LIFT the 503 gate raised at the top:
      // the node serves again, and no request between here and now saw stale pre-wipe data.
      ctx.awaitingWipeRestart = false;
      // Every in-process branch has cleared its journal by now (or never had one on disk).
      return { complete: true, journaled: false };
    } catch (error) {
      ctx.server.log.error(error, "Kill switch: the wipe threw partway");
      const detail = error instanceof Error ? error.message : String(error);
      return lockDownAndReportIncomplete(
        `KILL SWITCH NOTICE: the wipe failed partway (${detail}). Some data may remain. ${restartAdvice()}`,
      );
    }
  }

  return {
    executeKillSwitchBody,
    executeKillSwitch,
  };
}

/**
 * The stored `config` row with sync turned off and nothing else changed. A missing or unreadable row becomes
 * the pause alone.
 */
function configRowWithSyncOff(stored: string | undefined): string {
  let row: Record<string, unknown> = {};
  try {
    const parsed: unknown = stored === undefined ? undefined : JSON.parse(stored);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      row = parsed as Record<string, unknown>;
    }
  } catch {
    // An unreadable row is replaced.
  }
  const sync = row.sync && typeof row.sync === "object" && !Array.isArray(row.sync) ? row.sync : {};
  return JSON.stringify({ ...row, sync: { ...sync, enabled: false } });
}
