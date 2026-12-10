// Admin: claim, config read/patch, kill switch, and the unauthenticated panic token, registered over the
// shared AppContext.
import { AdminClaimRequestSchema, KillSwitchRequestSchema, LlmModelsRequestSchema, type LoamConfig, type LoamConfigUpdate, LoamConfigUpdateSchema, PanicRequestSchema, sameUrlOrigin, UserSchema } from "@loam/schema";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import type { AppContext } from "./app-context.js";
import { configRowJson, mergeConfig } from "./config.js";
import { storageIsFull } from "./db.js";
import { activeBackendKey, llmProviderRefusal } from "./llm.js";
import { errorBody } from "./errors.js";
import { makeAdminSetupCode } from "./identity.js";
import type { KillSwitchResult } from "./kill-switch.js";
import { hashSecret, timingSafeEqualStrings, verifySecret, verifySecretAsync } from "./secrets.js";

/**
 * The 503 body for an Emergency Reset that could not finish. With the wipe journal on disk the next boot
 * deletes everything before it serves, so a restart finishes the wipe (`wipe_incomplete`); without it (the
 * journal write itself failed) a restart would serve whatever survived, so the admin has to fire the reset
 * again (`wipe_unrecorded`). The two codes keep a client that translates by code from promising the wrong
 * one, and `journaled` carries the same fact for a caller that reads the body itself (the host launcher).
 */
function incompleteWipeBody(result: KillSwitchResult): { error: string; code?: string; journaled: boolean } {
  const body = result.journaled
    ? errorBody("The emergency wipe could not be completed; the node is locked down. Restart it to finish the wipe.")
    : errorBody(
        "The emergency wipe could not be completed and could not be recorded; the node is locked down. Restart it and fire the Emergency Reset again.",
      );
  return { ...body, journaled: result.journaled };
}

/**
 * Keep config.json authoritative for the launcher-owned `llm.onDevice` block. When config.json carries it,
 * the load ignores the DB row's copy (see `withoutLauncherOwnedKeys`), so an admin edit of `llm.onDevice`
 * saved only to the DB would be silently undone at the next boot. Such an edit is written through to
 * config.json instead (the launcher's own read-modify-write format: every other key is preserved), durably.
 *
 * @returns `"skipped"` when the edit doesn't change `llm.onDevice` or config.json doesn't carry it (the DB
 *   row then holds it as for any other key), `"written"` on a durable write, `"failed"` otherwise.
 */
function writeThroughLauncherOwnedOnDevice(ctx: AppContext, previous: LoamConfig, next: LoamConfig): "skipped" | "written" | "failed" {
  if (JSON.stringify(previous.llm.onDevice) === JSON.stringify(next.llm.onDevice)) {
    return "skipped";
  }

  let file: unknown;
  try {
    file = JSON.parse(readFileSync(ctx.configPath, "utf8"));
  } catch (error) {
    // Absent file → nothing owns the key. An unreadable one failed (or will fail) the boot, so it can't be
    // the source of the running config's `llm.onDevice` either.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "skipped";
    }
    ctx.server.log.error(error, "Could not read config.json to save llm.onDevice");
    return "failed";
  }

  const llm = file && typeof file === "object" ? (file as { llm?: unknown }).llm : undefined;
  if (!llm || typeof llm !== "object" || (llm as { onDevice?: unknown }).onDevice === undefined) {
    return "skipped";
  }

  // Only the fields this save changed go onto the block as the file holds it NOW. The launcher rewrites the
  // block while the node runs (the model manager activating or switching off a model, effective at the next
  // start), so the copy in memory can be older than the file: writing it back whole undid that.
  const fileBlock = (llm as { onDevice: unknown }).onDevice;
  const merged: Record<string, unknown> = fileBlock && typeof fileBlock === "object" ? { ...(fileBlock as Record<string, unknown>) } : {};
  const before = previous.llm.onDevice as Record<string, unknown>;
  const after = next.llm.onDevice as Record<string, unknown>;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) {
      continue;
    }
    if (after[key] === undefined) {
      delete merged[key];
    } else {
      merged[key] = after[key];
    }
  }
  (llm as { onDevice: unknown }).onDevice = merged;
  return ctx.lifecycle.durableWriteFileSync(ctx.configPath, JSON.stringify(file, null, 2)) ? "written" : "failed";
}

/** Register the admin routes: claim, config get/patch, kill switch, panic token. */
export function registerAdminRoutes(ctx: AppContext): void {
  // The hash a panic attempt is checked against on a node with no token, so the check costs the same as a real
  // one (see the route). Made once here, not lazily: a first probe that paid for two scrypts would stand out.
  const unarmedPanicHash = hashSecret(randomBytes(32).toString("hex"));

  ctx.server.post(
    "/api/admin/claim",
    // `allowList: () => false` so internal tunnel re-dispatches count too: route configs otherwise inherit
    // the global limiter's tunnel exemption, which would lift this cap for any client using the tunnel
    // (the same reason `semanticRateLimit` exists — see transport-server.ts). Counted per address, so an
    // IPv6 neighbour can't spend the admin's budget.
    { config: { rateLimit: { max: 10, timeWindow: "1 minute", allowList: () => false, perAddress: true } } },
    async (request, reply) => {
    const body = AdminClaimRequestSchema.safeParse(request.body);

    if (!body.success) {
      return reply.code(400).send(errorBody("Invalid admin claim request"));
    }

    const currentUser = ctx.ensureSessionUser(ctx.getSessionUserId(request, reply));

    // Only the host phone's own WebView holds the launcher's host token, and it presents it on every page
    // load (already admin or not), so this is who the host phone's message notifications are for. That
    // window is on loopback (the tunnel forwards the real caller's address), so the token counts only from
    // there: a leaked token presented from the LAN is a wrong secret like any other.
    const hostTokenPresented =
      ctx.requestFromLoopback(request) && !!ctx.options.hostToken && timingSafeEqualStrings(body.data.secret, ctx.options.hostToken);
    if (hostTokenPresented) {
      ctx.hostDeviceUserId = currentUser.id;
    }

    if (currentUser.isAdmin) {
      // Spend a one-time code from the host's screen anyway, so a link opened in a browser that was already
      // admin isn't left usable by someone else for the rest of its 10 minutes.
      ctx.adminClaimCodes.consume(body.data.secret);
      return ctx.rolesVisibleUser(currentUser);
    }

    const strategy = ctx.effectiveAdminBootstrap();
    const hostToken = ctx.options.hostToken;

    // `hostDevice` is claimable only when a launcher actually minted a token this boot — a desktop node
    // merely CONFIGURED with the strategy has nothing to claim against, so it answers like `none` and never
    // touches the attempt limiter.
    if (
      (strategy !== "setupCode" && strategy !== "passphrase" && strategy !== "hostDevice") ||
      (strategy === "hostDevice" && !hostToken)
    ) {
      return reply.code(403).send(errorBody("Admin claiming is not enabled on this LOAM node"));
    }

    // Persist first, then mirror onto the live record and broadcast (the house mutator order), and clear
    // `pending`: under `access.joinPolicy: "approval"` the claimer's session was created pending, and an
    // admin still marked pending is locked out of every participation-gated route — including the
    // approval queue — so a fresh approval-policy node would have no one able to let anyone in. The reply is
    // the claimer's own record as every self-facing route shows it (`rolesVisibleUser`: roles, never
    // `shadowBanned`), not the stored row.
    const promote = () => {
      const next = UserSchema.parse({ ...currentUser, isAdmin: true, pending: false });
      ctx.store.upsertUser(next);
      Object.assign(currentUser, next);
      ctx.broadcast({ type: "userUpserted", user: currentUser });
      return ctx.rolesVisibleUser(currentUser);
    };

    // `hostDevice`: the secret is the launcher's per-boot host token, which only the
    // host's own WebView receives — never a config value, never advertised, never persisted. A CORRECT
    // token is honoured BEFORE the per-IP attempt limiter: the host's own claim arrives from
    // loopback, a bucket every co-located Android app can also hit, and a 256-bit random token cannot be
    // brute-forced, so exempting a match costs nothing — while a wrong guess still counts against the bucket.
    // The right token from any address but loopback is a wrong guess too (`hostTokenPresented`).
    if (strategy === "hostDevice" && hostTokenPresented) {
      return promote();
    }

    // A banned person can't become admin with a setup code or passphrase either: a ban keeps their cookie
    // resolving to the banned identity (F-011), and an admin can't then be banned. Refused before the
    // limiter, so it spends no attempt. (The host token above is the host phone itself and still counts.)
    if (currentUser.banned) {
      return reply.code(403).send(errorBody("You have been removed from this node"));
    }

    // Or a one-time code the host's own screen handed out (admin-links.ts): the terminal UI's "open as
    // admin" link. Spent on first use, so honoured before the limiter like the token. A banned person can't
    // use one (the host's People screen refuses them too), and doesn't spend it trying.
    if (strategy === "hostDevice" && hostToken && !currentUser.banned && ctx.adminClaimCodes.consume(body.data.secret)) {
      return promote();
    }

    // Key on the caller's address: a session-id key could be reset by simply omitting the cookie. Per address
    // with a wider per-/64 bound (`attemptRateLimited`), so neither a LAN neighbour nor cycling addresses wins.
    if (ctx.attemptRateLimited(ctx.claimAttempts, request.ip)) {
      return reply.code(429).send(errorBody("Too many claim attempts; try again later"));
    }

    const expected = strategy === "setupCode" ? ctx.adminSetupCode : strategy === "passphrase" ? ctx.appConfig.admin.passphrase : undefined;
    const secretMatches =
      !!expected &&
      (strategy === "setupCode" ? timingSafeEqualStrings(body.data.secret, expected) : verifySecret(body.data.secret, expected));

    if (!secretMatches) {
      return reply.code(403).send(errorBody("Invalid admin secret"));
    }

    if (strategy === "setupCode") {
      ctx.adminSetupCode = undefined;
    }

    return promote();
  });

  ctx.server.get("/api/admin/config", async (request, reply) => {
    const currentUser = ctx.ensureSessionUser(ctx.getSessionUserId(request, reply));

    if (!currentUser.isAdmin) {
      return reply.code(403).send(errorBody("Admin access required"));
    }

    return ctx.redactedConfig();
  });

  ctx.server.post("/api/admin/llm/models", async (request, reply) => {
    const currentUser = ctx.ensureSessionUser(ctx.getSessionUserId(request, reply));

    if (!currentUser.isAdmin) {
      return reply.code(403).send(errorBody("Admin access required"));
    }

    const body = LlmModelsRequestSchema.safeParse(request.body);

    if (!body.success) {
      return reply.code(400).send(errorBody("Invalid LLM models request"));
    }

    // Always 200: a backend's failure is the answer (`ok: false` + code), not this node's. A 401 here would
    // read to the client's transport as its own session expiring.
    return ctx.llm.listModels(body.data);
  });

  ctx.server.post("/api/admin/kill-switch", async (request, reply) => {
    const currentUser = ctx.ensureSessionUser(ctx.getSessionUserId(request, reply));

    if (!currentUser.isAdmin) {
      return reply.code(403).send(errorBody("Admin access required"));
    }

    if (!ctx.appConfig.killSwitch.enabled) {
      return reply.code(403).send(errorBody("The kill switch is not enabled on this LOAM node"));
    }

    const body = KillSwitchRequestSchema.safeParse(request.body ?? {});

    if (!body.success) {
      return reply.code(400).send(errorBody("Invalid kill-switch request"));
    }

    if (ctx.appConfig.killSwitch.requireConfirmation && body.data.confirm !== "wipe") {
      return reply.code(400).send(errorBody('Confirmation required: send { "confirm": "wipe" }'));
    }

    // Reflect the wipe RESULT — never report success on an INCOMPLETE wipe (deletion
    // incomplete/unverifiable → the node is 503-locked and the wipe is retried on the next boot).
    const result = await ctx.executeKillSwitch();
    if (!result.complete) {
      return reply.code(503).send(incompleteWipeBody(result));
    }
    return { ok: true };
  });

  // Unauthenticated panic trigger: fires the kill switch with a pre-shared token so a wipe can be
  // set off fast (bookmark/NFC/second device) without navigating the admin UI. 404s unless a token
  // is configured, so the route stays indistinguishable from absent on ordinary nodes.
  ctx.server.post(
    "/api/panic",
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "1 minute",
          // Count internal tunnel re-dispatches too, per address (see the claim route above).
          allowList: () => false,
          perAddress: true,
          // Answer 404 (not the default 429) when the route limit trips, so a rate-limited prober
          // sees the same "not found" as every other failure path here — no 429 to reveal the route.
          errorResponseBuilder: () => {
            const error = new Error("Not found") as Error & { statusCode: number };
            error.statusCode = 404;
            return error;
          },
        },
      },
    },
    async (request, reply) => {
    // Every non-success answers 404 — identical to an unconfigured node — so a prober can't tell a
    // panic-armed node from a plain one (only someone holding the token learns otherwise, and that
    // fires the wipe). The rate limiter still blocks brute force; it just doesn't reveal itself.
    const body = PanicRequestSchema.safeParse(request.body);

    if (!body.success) {
      return reply.code(404).send(errorBody("Not found"));
    }

    // Attempts are counted, and a caller over the limit refused before any scrypt, whether or not a token is
    // set: both nodes then refuse the same attempts, equally fast, and a refused caller costs no hashing.
    const armed = ctx.appConfig.killSwitch.enabled && !!ctx.appConfig.killSwitch.panicToken;

    if (ctx.attemptRateLimited(ctx.panicAttempts, request.ip)) {
      return reply.code(404).send(errorBody("Not found"));
    }

    // Spend the scrypt on every attempt the limiter lets through, armed or not, against a stand-in hash when
    // there is no token: a configured node's check takes tens of milliseconds, and answering an unarmed node's
    // 404 faster than a wrong token's would tell the prober which it is. Off the event loop
    // (`verifySecretAsync`), so a prober can't stall the node by paying for those milliseconds on every request.
    const generation = ctx.wipeGeneration;
    const matches = await verifySecretAsync(body.data.token, armed ? (ctx.appConfig.killSwitch.panicToken as string) : unarmedPanicHash);

    if (!armed || !matches) {
      return reply.code(404).send(errorBody("Not found"));
    }

    // One token press, one reset: a reset that started while this request's check ran (a second tap, a
    // retried request) is the one this caller asked for. It is joined while it runs and its outcome reused
    // once it has finished; starting another would run the whole wipe twice, and on a node whose launcher
    // holds the database key, rewrite the wipe journal and call the launcher a second time.
    // The token holder proved it, so an incomplete wipe is reported honestly (503),
    // not as a false `{ ok: true }`. Only genuine probing (bad/absent token, above) stays a uniform 404.
    const result = ctx.wipeGeneration !== generation && ctx.latestWipe ? await ctx.latestWipe : await ctx.executeKillSwitch();
    if (!result.complete) {
      return reply.code(503).send(incompleteWipeBody(result));
    }
    return { ok: true };
  });

  ctx.server.patch("/api/admin/config", async (request, reply) => {
    const currentUser = ctx.ensureSessionUser(ctx.getSessionUserId(request, reply));

    if (!currentUser.isAdmin) {
      return reply.code(403).send(errorBody("Admin access required"));
    }

    const body = LoamConfigUpdateSchema.safeParse(request.body);

    if (!body.success) {
      return reply.code(400).send(errorBody("Invalid config update request"));
    }

    const result = applyConfigUpdate(ctx, body.data);
    if (!result.ok) {
      return reply.code(result.status).send(errorBody(result.error));
    }
    return ctx.redactedConfig();
  });
}

/**
 * Merge, check and commit a config change: the whole of `PATCH /api/admin/config` after authorisation,
 * shared with the host's own screen (`LoamApp.host.updateConfig`) so the two can never validate differently.
 */
export function applyConfigUpdate(
  ctx: AppContext,
  update: LoamConfigUpdate,
): { ok: true } | { ok: false; status: 400 | 500 | 507; error: string } {
  // A link code (sync-links.ts) is written by setup and removed once used; a form an admin loaded
  // earlier still holding it must not put a spent code back, nor can a save add one.
  if (update.sync?.peers) {
    update.sync.peers = update.sync.peers.map(({ linkCode, ...peer }) => {
      const saved = ctx.appConfig.sync.peers.find((entry) => entry.url === peer.url);
      return linkCode && saved?.linkCode === linkCode ? { ...peer, linkCode } : peer;
    });
  }

  let next: LoamConfig;

  try {
    next = mergeConfig(ctx.appConfig, update);
  } catch {
    return { ok: false, status: 400, error: "Invalid config values" };
  }

  next = withoutKeyForNewServiceOrigin(ctx.appConfig, next, update);

  // Passphrase bootstrap without a passphrase would advertise a claim flow that can never
  // succeed (and clearing the passphrase while the mode is active would lock admins out).
  if (next.admin.bootstrap === "passphrase" && !next.admin.passphrase) {
    return { ok: false, status: 400, error: "The passphrase bootstrap strategy requires a passphrase" };
  }

  // Validate the assistant bot BEFORE persisting: a botId naming an existing person would otherwise turn
  // them into a bot (demoting an admin past the no-demote rule), and a bot record that fails validation
  // would 500 here and then fail the next boot.
  if (ctx.llm.botConfigError(next)) {
    return { ok: false, status: 400, error: "Invalid config values" };
  }

  // A hardened network never sends its members' messages to a cloud service (docs/09), and a network whose
  // launcher requires encryption never sends them over plain HTTP to another machine: refuse the save, with
  // a code the admin screen words, rather than persist a backend `ensureBotUser` would then skip. A save
  // that leaves an already-refused backend exactly as it was is let through: that backend stays off (the
  // admin screen says why, from `redactedConfig`'s `llm.refusal`), and refusing it would block every other
  // setting on a network that upgraded with one (an Android host with a LAN Ollama over plain HTTP).
  const refusal = llmProviderRefusal(next, ctx.options);
  const unchanged =
    refusal !== undefined &&
    llmProviderRefusal(ctx.appConfig, ctx.options) === refusal &&
    activeBackendKey(ctx.appConfig.llm) === activeBackendKey(next.llm);
  if (refusal && !unchanged) {
    return { ok: false, status: 400, error: refusal };
  }

  const committed = commitAdminConfig(ctx, next);
  if (committed === "storage_full") {
    // The answer every other write gives on a full disk, so the admin learns why the save didn't take.
    return { ok: false, status: 507, error: "The host's storage is full" };
  }
  if (committed === "failed") {
    return { ok: false, status: 500, error: "Internal server error" };
  }
  return { ok: true };
}

/**
 * The chat service's saved API key is only ever sent to the origin it was saved for: a save that moves
 * `llm.openai.baseUrl` to another origin (`sameUrlOrigin`) without carrying a new key drops the saved one,
 * so the next DM can't hand it to the new host. A change of path on the same origin keeps it. Boot keeps the
 * drop: `loadAppConfig` never pairs config.json's key with a stored address on another origin.
 */
function withoutKeyForNewServiceOrigin(current: LoamConfig, next: LoamConfig, update: LoamConfigUpdate): LoamConfig {
  const before = current.llm.openai.baseUrl;
  const after = next.llm.openai.baseUrl;
  if (next.llm.openai.apiKey === undefined || after === before || sameUrlOrigin(before, after) || update.llm?.openai?.apiKey?.trim()) {
    return next;
  }
  return { ...next, llm: { ...next.llm, openai: { ...next.llm.openai, apiKey: undefined } } };
}

/**
 * Apply a validated admin config and everything that follows from it: persist, drop peer state a change
 * may have invalidated, setup-code bookkeeping, the bot and mesh identities, and the `configUpdated`
 * broadcast. Shared by `PATCH /api/admin/config` and accepting a sync link request. "failed" (nothing
 * applied) when a launcher-owned `llm.onDevice` edit couldn't reach config.json or the row couldn't be stored
 * (config.json's `llm.onDevice` is then put back as it was); "storage_full" (nothing applied either) when the
 * row couldn't be stored because the disk is full, so the route can say so.
 */
export function commitAdminConfig(ctx: AppContext, next: LoamConfig): "ok" | "failed" | "storage_full" {
  // Before anything is applied: a launcher-owned `llm.onDevice` edit that can't reach config.json would be
  // reverted at the next boot, so refuse the whole save rather than half-apply it.
  const onDeviceWrite = writeThroughLauncherOwnedOnDevice(ctx, ctx.appConfig, next);
  if (onDeviceWrite === "failed") {
    return "failed";
  }

  const switchedToSetupCode = next.admin.bootstrap === "setupCode" && ctx.appConfig.admin.bootstrap !== "setupCode";
  const switchedAwayFromSetupCode =
    ctx.appConfig.admin.bootstrap === "setupCode" && next.admin.bootstrap !== "setupCode";
  const bootstrapChanged = next.admin.bootstrap !== ctx.appConfig.admin.bootstrap;
  // Stored before it is applied, like every other change: a write that fails (a full disk) must not leave a
  // new name, join policy or encryption mode in force that the next start then forgets. `next` is always the
  // operator's real intent (Developer Mode never changes it; the plaintext override is a read-time projection
  // via `effectiveTransportEncryption()`), so the row can never carry a dev-forced "off" into a later run.
  try {
    ctx.store.setConfigValue("config", configRowJson(next));
  } catch (error) {
    ctx.server.log.error({ err: error }, "Couldn't store the settings; nothing was changed");
    // config.json already holds the new `llm.onDevice` block, and the file wins for that block at the next
    // start: put the old block back, so a refused save doesn't take effect there either.
    if (onDeviceWrite === "written" && writeThroughLauncherOwnedOnDevice(ctx, next, ctx.appConfig) !== "written") {
      ctx.server.log.error("Couldn't put llm.onDevice back in config.json after the failed save; the next start uses the new value");
    }
    return storageIsFull(error) ? "storage_full" : "failed";
  }
  ctx.appConfig = next;
  // An ephemeral-key node's database, and the row just stored in it, is gone at the next start: config.json is
  // the only place the save can outlive it (`keepConfigForNextStart`). The save stands either way, since a
  // setting that lasts until the node stops still beats one that was refused (join by approval turned on
  // in the middle of an event, say), but it must not be silent.
  if (ctx.lifecycle.ephemeralDbKey && !ctx.lifecycle.keepConfigForNextStart(next)) {
    ctx.server.log.error(
      "The settings were saved for this run only: config.json could not be written, and this node's database " +
        "is new at every start, so they will be lost when it stops.",
    );
  }
  // `required` (set directly, or by the hardened profile) is checked when a socket connects; a socket that
  // connected under `optional` without a bound session would otherwise keep receiving every event, in the
  // clear if it had no session key. Close those the moment the mode changes, before anything below can
  // broadcast to them (mesh identities, the bot, `configUpdated`) or throw and skip the close.
  if (ctx.effectiveTransportEncryption() === "required") {
    ctx.closeUnboundSockets();
  }
  // An Emergency Reset's "sync paused" notice ends once sync is on again or there is no peer left to sync with.
  if (next.sync.enabled || !next.sync.peers.length) {
    ctx.lifecycle.clearSyncPausedByReset();
  }
  // Drop live sync-status for peers an admin just removed, so sync.peerSyncStatus can't accrete entries
  // for peers that no longer exist (docs/15 #9).
  const activePeerUrls = new Set(ctx.appConfig.sync.peers.map((peer) => peer.url));
  for (const url of [...ctx.sync.peerSyncStatus.keys()]) {
    if (!activePeerUrls.has(url)) {
      ctx.sync.peerSyncStatus.delete(url);
    }
  }
  // Same cleanup for queued missing-attachment retries: a removed peer's work items
  // would otherwise sit in the table until `sync.retryMissingAttachments`' own defensive check happened to
  // run — drop them immediately so a peer the operator just removed is never contacted again.
  for (const record of ctx.store.loadMissingAttachments()) {
    if (!activePeerUrls.has(record.peerUrl)) {
      ctx.store.clearMissingAttachment(record.messageId, record.attachmentId);
    }
  }
  // Drop every cached puller-side transport session (docs/08): a peer's URL, pinned transportKey, or
  // the sync token may have just changed, so an entry established under the old config could be stale
  // or pinned to a now-wrong key. They re-handshake lazily on the next sync tick.
  ctx.sync.peerTransportSessions.clear();
  // Offers refused under the old config (replies or public channels off, a smaller body cap, relaying off…)
  // may be acceptable now: fetch them again at the next round rather than after the refusal expires.
  ctx.sync.forgetRefusedOffers();
  // Switching INTO setupCode bootstrap at runtime must mint a code — otherwise the claim flow is
  // enabled but no code was ever generated, so `allowAdminClaim` stays false and no one can claim
  // (docs/15 #8). Only on the transition (not every PATCH while already in setupCode), so a code
  // consumed by an earlier claim isn't silently re-minted. `/api/admin/claim` grants admin against
  // a valid code regardless of existing admins, so this is the intended "let someone claim" lever.
  if (ctx.effectiveAdminBootstrap() === "hostDevice" && next.admin.bootstrap !== "hostDevice") {
    // This host device pins the effective strategy to `hostDevice` (its launcher's per-boot token — see
    // `effectiveAdminBootstrap`). The PATCH is persisted as the operator's intent (it applies the moment
    // this data dir runs without a host token), but minting/advertising a setup code or passphrase claim
    // here would announce a claim path that can never succeed on this device. Said only for a save that
    // changed the setting: every other save on a `loamnet` or Android node would repeat it.
    if (bootstrapChanged) {
      ctx.server.log.warn(
        `admin.bootstrap "${next.admin.bootstrap}" saved, but this host device enforces "hostDevice": the setting takes effect only where no host token is minted`,
      );
    }
  } else if (switchedToSetupCode && ctx.adminSetupCode === undefined) {
    ctx.adminSetupCode = makeAdminSetupCode();
    ctx.server.log.info(`Admin setup code (single use): ${ctx.adminSetupCode}`);
  } else if (switchedAwayFromSetupCode) {
    // Leaving setupCode invalidates the outstanding code immediately, so a later switch back mints a
    // fresh one (and a code minted for a now-abandoned mode can't be claimed later).
    ctx.adminSetupCode = undefined;
  }
  ctx.llm.ensureBotUser();
  // Enabling mesh mints + publishes identity keys for existing local users so they're reachable.
  ctx.mesh.ensureAllMeshIdentities();
  ctx.broadcast({ type: "configUpdated", networkConfig: ctx.currentNetworkConfig() });
  // If presence was just enabled, connected clients need the current roster to light up: sent even when
  // the online set is unchanged since presence was last announced.
  ctx.broadcastPresence(true);
  return "ok";
}
