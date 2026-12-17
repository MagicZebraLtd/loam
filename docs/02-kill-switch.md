# 02 — Kill switch (fast data wipe)

> **Status: landed.** `killSwitch: { enabled (default false), requireConfirmation (default true),
> panicToken? }` in the shared config schema; `POST /api/admin/kill-switch` (admin + enabled +
> `{ "confirm": "wipe" }` when confirmation is on) and unauthenticated `POST /api/panic` (404
> unless `killSwitch.enabled` is on **and** a token ≥16 chars is configured, `routes-admin.ts` `armed`; a
> token left on a disabled switch answers exactly like no token, so the operator can't tell it is dead;
> rate-limited; the token is stored **scrypt-hashed**, so a seized node's config does not reveal it. Attempts
> are counted whether or not a token is set, a caller over the attempt limit gets the uniform 404 before any
> scrypt, and scrypt runs only for attempts the limiter lets through, against a stand-in hash on a node with
> no token, so an armed and an unarmed node refuse the same attempts equally fast. The attempt limiter checks
> the IPv6 /64 bound first and refuses a spent /64 without counting the address. The route records the wipe
> generation before scrypt; if a reset started or finished meanwhile it joins or reuses that reset
> (`ctx.latestWipe`, the most recent `executeKillSwitch` promise, never cleared) instead of starting a
> second one, which on a fixed-key node would rewrite the journal and call the launcher twice). The wipe empties all tables via the DAL's `wipeAll()`
> (on a plaintext store, which runs with `secure_delete` on, the deleted rows are zeroed in the file;
> see "What the plaintext wipe does now" below),
> deletes `avatars/` and `attachments/`, invalidates every session, broadcasts a `wipe` event, closes all sockets, and
> re-seeds defaults — config survives so the switch can fire again. Clients purge IndexedDB,
> localStorage, service worker + caches, and show a neutral "Disconnected" screen. A wipe also clears
> everything the page holds in memory, as an identity change does: the DM inbox, read markers, typing,
> presence, toasts and the error banner. Admin UI has a
> Safety panel with type-to-confirm arming. A client that was **offline** during the wipe (so missed the
> `wipe` event) purges its cache when it reconnects: it records the last server-confirmed identity
> (`loam.confirmedUserId`) and treats a different `currentUser` on its next boot as a reset. That record is
> per origin, so it works only when the node comes back at the **same address**: a copy saved under an
> earlier address (a hotspot address that changed after the host phone rebooted, a `loamnet` or desktop
> node that stepped to the next free port) is never purged by any later reset.
>
> **What a reset does not reach** (and the public copy says so). (1) **Linked networks** keep their own copy
> of this node's public channels, their authors and pictures. Every reset turns sync off and keeps the
> peer list ("Sync after a reset" below); turning sync on again pulls that copy back in, since `wipeAll()`
> deleted the tombstones that would block it. (2) **The `loamnet` admin's browser on an unencrypted node**
> keeps an IndexedDB copy like any member's browser, until the reset reaches it (at once when it is
> connected, otherwise at its next connect to the same address). On an encrypted node, ephemeral ones
> included, a browser that opens LOAM over loopback is told to keep none (`hostNoLocalCache` in
> `/api/bootstrap`, see below), so only a copy an older version wrote is left, and the next visit to that same
> address deletes it. `loamnet`'s own link moved from `localhost` to `127.0.0.1`, so a copy an older version
> left under `localhost` is no longer visited: clear the site data for `localhost` in the browser's settings.
> Don't open that address to clear it: the link moved because another account on the computer can answer for
> `localhost`, and its page would be able to read that copy. A browser that opens the node by its LAN address is an ordinary member's browser. (3) **Copies under an earlier
> address** (above). (4) **OS backups** of the host's data folder. (5) Browser history and address-bar
> suggestions (see "What a wipe cannot reach" below). (6) **Log lines already written** (a terminal's
> scrollback, a file the operator sends the log to). A request line names the matched route pattern
> (`/api/dms/:userId`), `[page]`, `[unmatched]` or `[tunnelled]`, never the concrete path, so it names no
> conversation or person, but it carries the caller's address and the time. The Android host logs no
> request lines (docs/04). A browser's HTTP cache is not on this list: every `/api/` response, pictures
> included, is `Cache-Control: no-store`, so no browser keeps a copy there. **Now with a cryptographic wipe when encryption at rest
> is on** (`LOAM_DB_KEY`): instead of a logical `DELETE`, the kill switch closes the store, deletes
> the DB files (`loam.db`/`-wal`/`-shm`), and — in `ephemeral` mode — rotates to a fresh random key,
> so any bytes still physically present on flash become unreadable. Every branch also removes the
> `.loam-recovery-*` snapshots a "start fresh" moves aside (an older DB set + plaintext media) and their
> anchor — fail-closed (lock-down, 503) in the encrypted branches, best-effort with a loud warning in the
> plaintext logical wipe. Reboot in `ephemeral` mode also
> loses the key permanently. Known limitation: Node strings can't be reliably zeroed in RAM, so a
> device seized *while running* remains the weak case (documented honestly). **Second known
> limitation (external review, 15 August 2026): uploaded media, avatar and attachment files, live OUTSIDE the
> encrypted DB as plaintext files, so the cryptographic wipe does not apply to them; the kill switch
> deletes the files, which on flash is best-effort removal, not secure erasure.** Media-at-rest
> encryption is tracked in `docs/29` (Track 2). Remaining (future): duress/decoy passphrase; RAM
> key-zeroing via a native buffer.
>
> **Failure handling.** Every in-process branch of the wipe runs under one guard: if a store call
> (`wipeAll()`, the reopen after the files are deleted, the reload) or the filesystem throws partway, the
> wipe is reported as **incomplete** exactly like a deletion that could not be verified: the `wipe` event is
> still broadcast so clients purge, sockets are closed, in-memory state is dropped, and the node stays
> locked (every route but `/api/health` answers 503) until it is restarted. Every branch, the plaintext
> logical wipe and the ephemeral key rotation included, writes the wipe journal (`.loam-wipe-phase`: the
> intent plus the sanitized config snapshot) before its first destructive step, so the next boot finishes an
> interrupted wipe (deletes the database files and media, restores the config, re-seeds) before anything is
> served and stays locked if that fails; only when the journal itself could not be written does a restart
> not finish the wipe, and the notice and the 503 body then say so: the body's `code` is `wipe_incomplete`
> (a restart finishes it) or `wipe_unrecorded` (restart, then run the reset again), and its `journaled`
> field carries the same fact for the launcher, which also gets it from the in-process host reset; it is
> false once the journal has been cleared, since a failure after that point can't promise that a restart
> finishes the wipe. The route
> answers 503, never a 500 that would leave the gate raised with nothing told to purge. The plaintext logical
> wipe checkpoints the write-ahead log into `loam.db` (`checkpoint()`, which syncs the file) right after
> `wipeAll()`: the store commits under `synchronous = NORMAL`, so without it a power cut after the journal is
> cleared could roll the deletion back with nothing left to finish it. A checkpoint that comes back busy or
> partial counts as a failed wipe, so the node stays locked with its journal on disk.
>
> **A full disk.** Deleting rows needs room in the write-ahead log and the journal needs room for its file,
> so on a full disk an unencrypted node could do neither: the reset answered `wipe_unrecorded`, a restart
> served every message again, and a second reset failed the same way. When the logical wipe throws and no
> journal is on disk, the reset now deletes the database files and media instead
> (`deleteAndVerifyAllWipeArtifactsDurable`, which also syncs the folder so a power cut can't bring the
> files back), which needs no room and gives some back, writes the journal again now that there is room,
> opens a fresh database, puts the settings row back and checkpoints it. Between the deletion and that
> checkpoint the saved settings exist only in memory. If the fresh database can't take them (the disk filled
> again), the journal's snapshot restores them at the next start, all but the sync token and the chat
> service's key: no journal holds those two (it is a plain file), so the admin enters them again and a chat
> service that used the key comes back off. If the journal couldn't be written either,
> the node stays locked with the row held in memory, and the host's own Emergency Reset, run again in that
> process once there is room, stores it (a restart before that reads `config.json` alone, and the notice
> says so). It fails closed, as the fixed-key branches do, on a file it can't prove gone. With a journal on disk nothing changes: the
> node stays locked and the next boot finishes the wipe. The encrypted branches delete files first and
> were not affected. Run on a full disk image, both ways. While the disk is full every write is refused
> (a post, an edit, a delete and a new joiner all get a 507 `storage_unavailable` and change nothing; a locked or read-only file stays a 500), and `store.transaction`
> no longer hides the cause behind "cannot rollback - no transaction is active".
>
> Requests during a reset. Every branch runs the in-memory lockdown (`lockDownInMemory`) first, before its
> first durable write or await: the 503 gate goes up, the users, channels and messages mirrors, sessions,
> identity tokens, transport sessions, peer state and mesh state are emptied, `wipe` is broadcast, and the
> sockets are closed. The gate in `onRequest` sees only a request's headers, so a `preHandler` hook checks
> again just before the handler runs. It answers 503 while the gate is up, and also when a reset has started
> since the request was admitted: `onRequest` records the wipe generation, which each reset bumps. Internal
> tunnel re-dispatches pass through it too, and only `/api/health` is exempt. So a request admitted before
> the reset whose body arrives during or after it can't write into the fresh store. `wipeAll()` also deletes
> the stored transport key (the `transportIdentity` config row): the reset writes a fresh key only after its
> checkpoint, so a power cut right after a plaintext reset can't roll back to the old key and bring the old
> join QR back.
>
> **Durable writes on Windows.** The wipe journal and `config.json` are written to a staging file, flushed,
> renamed into place, and then the directory is flushed. Windows needs two changes to that recipe: the
> staging file is flushed through a handle opened for writing (FlushFileBuffers refuses a read-only one),
> and the directory flush is skipped, because Node has no way to flush a directory there. That makes the
> rename best-effort on Windows: Node renames without write-through, so the call can return before the
> change is on disk, and NTFS journaling only keeps the file system consistent after a crash; it doesn't
> promise the rename survived. After a power cut the old file or the new one is there (never a torn one),
> so a journal written just before the cut may be missing and the next boot would not finish that wipe.
> Before this, every durable write on a Windows `loamnet` host reported failure, so an Emergency Reset would
> have locked the node. The fix is covered by tests that emulate the Windows rules, but it has not yet been
> run on a real Windows machine (docs/25, O3).
>
> **Which branch a keyed node takes.** `persistent`/`passphrase` nodes take the journaled fixed-key wipe
> (delete, prove gone, journal, hand off or recreate); `ephemeral` nodes rotate their RAM key. A real key
> with no declared `LOAM_DB_ENCRYPTION_MODE` (the `loamnet --encrypt` CLI, a bare `LOAM_DB_KEY=<secret>`)
> is a fixed key, so both entry points (`server.ts`, `embedded.ts`) treat it as `passphrase` and it gets the
> journaled branch too; only the literal `LOAM_DB_KEY=ephemeral` is ephemeral.
>
> **Sync after a reset (review 2026-11-07 F-005).** Every branch turns `sync.enabled` off before it deletes
> anything, and keeps the peer list. The wipe empties the tombstones, the imported-record provenance and the
> users that would refuse a re-import, and a linked network still holds every public post, author and
> picture this node had, so with sync left on the next round (30 s by default) handed them all back to the
> emptied node. The in-process branches (plaintext, ephemeral, no-hook fixed key) persist the paused config
> in the database and keep the token; the restarting ones (the hooked fixed-key wipe, and any wipe finished
> by the boot-time resume) carry it in the sanitized snapshot in `.loam-wipe-phase` / `config.json`, which
> also strips the plaintext bearer `sync.token` (and the chat service's API key). Each reset that found sync
> on leaves `.loam-sync-off-after-reset` in the data folder (JSON: when, and whether a token was set); every
> boot logs it, `GET /api/admin/sync` reports it as `pausedByReset { at, tokenDropped }` and the admin Sync
> panel shows it, until an admin turns sync on again or removes every peer. Editing `config.json` does not
> lift the pause; turn sync back on in the admin Sync panel. **A linked network keeps its own
> copy** of the public channels: the reset cannot reach it, and turning sync on again brings that copy back.
> The admin reset dialog says so whenever peers are configured.

## Goal & threat model

A **config-gated, admin-triggered** action that deletes all LOAM data quickly. Primary threat model:
LOAM used at a protest under an oppressive regime, where a host device may be seized and must be
wiped fast. Secondary reality: many deployments (team-chat / open-Slack, long-running LLM servers) will
**not** want this — so it must be **off by default** and enabled explicitly in config. Keep it low-key
in the default UI (don't advertise heavily).

**Critical insight:** wiping only the server is not enough. Every connected client caches messages,
users, and channels in **IndexedDB** (`loam-poc` db) and identity in **localStorage**, plus the service
worker cache (then `loam-poc-v1`; today `loam-shell-<build hash>`, and the purge deletes every cache name
it finds). For the protest threat model, the kill switch must also tell connected
clients to purge their local copies. Server-only wipe leaves the conversation on every participant's
phone.

## Before it was built (historical)

> This section is the pre-implementation snapshot the design started from. None of it describes the code
> today: the wipe API, the `wipe` event and the client purge all exist (status block above), storage is
> SQLite, there are no seed users, the service worker cache is `loam-shell-<build hash>`, and nothing writes
> `loam.serverUrl` any more (the client still reads and removes it).

- **No wipe/config API exists.** Routes are enumerated in `CLAUDE.md`; there is no admin/config/wipe
  endpoint yet.
- **Server data**: in-memory `data` + `sessions` + `.loam/*.json` (→ SQLite after initiative 1) +
  `.loam/avatars/` files. A wipe must clear all of these and re-seed defaults (default channels, seed
  users, Ollama bot) so the node is usable afterwards — or intentionally leave it empty.
- **Broadcast**: `broadcast(event)` fans a `ClientEvent` to sockets; the union is `messageCreated |
  messageUpdated | messageDeleted | userUpserted`. Add a new `wipe`/`purge` event here.
- **Client cache**: `apps/client/src/lib/local-store.ts` (IndexedDB `loam-poc`, stores
  `channels/messages/sync/users`); localStorage keys in `app.tsx`: `loam.currentUserId`,
  `loam.currentUserCreatedAt`, `loam.lastConversation`, `loam.serverUrl`; service worker cache
  `loam-poc-v1`. The client's WS handler (`parseSocketEvent` + `onmessage`) must learn the new event.

## Design

### Server
- **Config** (see 03): `killSwitch: { enabled: boolean; requireConfirmation: boolean; panicToken?: string }`,
  default `enabled: false`. Add to the config schema/loader.
- **`wipeAll()` in the DAL** (initiative 1): within one transaction, delete all rows from
  `messages`/`users`/`sessions` (and channels), then re-seed defaults. Delete the `avatars/` dir
  contents. With **encryption at rest**, the strongest wipe is to drop the encryption key and delete the
  DB file (data becomes unrecoverable even from disk forensics) — another reason encryption pairs with
  this feature (see [decisions.md](decisions.md)).
- **Endpoint**: `POST /api/admin/kill-switch`, guarded by `currentUser.isAdmin` **and**
  `killSwitch.enabled`. On success: run `wipeAll()`, invalidate all sessions, and `broadcast({ type:
  "wipe" })` before closing sockets.
- **Optional panic trigger**: an unauthenticated `POST /api/panic` accepting a pre-shared `panicToken`
  (from config), so a wipe can be fired fast (bookmark/NFC/second device) without navigating the admin
  UI during a raid. Off unless a token is configured. Rate-limit and constant-time compare the token.

### Client
- Handle the `wipe` WS event: clear IndexedDB (delete the `loam-poc` database), remove the localStorage
  keys, unregister the service worker + delete every cache (`caches.keys()`; the design named
  `loam-poc-v1`), drop in-memory state, and show a
  neutral "disconnected" screen (avoid a scary banner that signals what happened).
- The admin who triggers it gets the same purge locally.
- **What a wipe cannot reach**: the browser's own history and address-bar suggestions on a joiner's phone
  keep the addresses it visited (`/#/channel/<id>`, `/#/dm/<user id>`), and a user id yields its generated
  display name (`@loam/display-name`). That is why a channel that isn't public gets an opaque `chan_<hex>` id rather
  than one made from its name, and why a reset is not a reason to promise a joiner that nothing is left on
  their own device: clearing browser history is theirs to do. The routes are in the fragment, which a
  browser never sends, so a reload or a restored tab asks the node for `/` alone and the ids never reach the
  wire; an address from before fragment routes (`/dm/<id>`) is sent once and rewritten in place. Nor does a reset reach a **linked network**,
  which keeps its own copy of the public channels (see "Sync after a reset" above).
- **The host machine's own browser** keeps no IndexedDB copy on an encrypted node: the desktop and Android
  hosts' windows are told by their launcher (`window.__loamHostNoLocalCache`), and any other browser on the
  host (the `loamnet` operator's) by the node, in `/api/bootstrap`'s `hostNoLocalCache` to loopback callers
  (docs/14). So a reset, or an ephemeral key's end, finds no IndexedDB copy of the network in that browser's
  profile (a copy an older version wrote is deleted on the next visit; deleted files on flash are not
  securely erased, as above). When the Android host app closes after a reset, it also deletes all of its
  WebView's cookies and storage natively (`deleteAllWebData`) and its setup record (`loam.setup`), so neither
  depends on the page hearing the `wipe` frame and setup no longer names the erased network. A fixed-key
  reset that an earlier launch left unfinished is finished at the next launch after setup has run: it
  clears the WebView's data and the key but keeps the setup just made and boots on (docs/04).

### Data-at-rest caveat (document honestly)
SQLite leaves data in the main DB file, `-wal`, and `-journal`, and deleted rows/files may be
recoverable by forensic tools on flash storage. A `DELETE FROM` is **not** secure erasure. The robust
answer is **encryption at rest** (SQLCipher/libsql) where the wipe throws away the key. If encryption is
out of scope, note the limitation in user-facing docs rather than overpromising.

**What the plaintext wipe does now.** A plaintext store (`node:sqlite`, or plain `better-sqlite3` on the
Android host) opens with `PRAGMA secure_delete = ON`, so SQLite overwrites deleted rows with zeros instead
of leaving them in free pages and freed cell space. That only covers deletes made with it on: a node
upgraded from a build without it still has the rows it deleted before (expired messages, removed
channels) in free pages. So after `wipeAll()` the wipe runs `VACUUM`, which rebuilds the file from the
live rows alone (cheap, since the tables are empty by then), then checkpoints the write-ahead log into
`loam.db` and truncates it, so a copy of the database file taken after the reset no longer holds the
deleted text, whenever it was deleted (tests check the file bytes, including after an older build's
deletes). A wipe interrupted and finished at boot deletes the database files instead. That is still **not** secure erasure on flash: the zeros
are written to new blocks, and the flash translation layer may keep the old ones until it reuses them, so
someone who reads the raw chip can still find older copies, as with the WAL frames written before the
reset. Encryption at rest is still the answer for that. The cost is small: the pragma only adds zeroing to
deletes and rewrites, and the server test suite ran in about the same time with it (34.3 s against 33.9 s).

## UX decisions (confirm with owner — see [decisions.md](decisions.md))
- **Speed vs. accident-prevention**: a raid wants one tap; normal ops want a confirm. Recommendation:
  config `requireConfirmation` (default true for team use), and a fast path (hold-to-fire or panic
  token) for protest deployments.
- **Remote-wipe connected clients?** Strong recommendation: **yes** — it's the point of the feature.
- **Duress/decoy** (a second passphrase that wipes instead of unlocking) — possible later; note as future.

## Testing
- DAL `wipeAll()` empties all tables and re-seeds (or leaves empty) as specified.
- Endpoint auth matrix: non-admin → 403; admin with `enabled:false` → 403/404; admin with `enabled:true`
  → wipes + broadcasts.
- Client reducer for the `wipe` event clears IndexedDB/localStorage/caches (jsdom test).
- Panic-token compare rejects wrong/absent tokens.

## Depends on
- Initiative 1 (`wipeAll()` DAL method, transactional store).
- Initiative 3 (admin auth + config editing to toggle `killSwitch.enabled` and trigger it from the UI).
