# 25. Backlog (outstanding work)

> **Status: current. This is the list of open work.** §0 lists what is open after the 9 October 2026
> review; more items will be added there. The numbered sections from §1 on are the older per-item
> reference (July and August 2026). Some of their rows have shipped since and are kept for their design
> notes, and [docs/29](29-next-phase.md), which used to assign them to tracks, is now historical. The
> public summary is the [roadmap](roadmap.md).

## 0. Open after the 9 October 2026 review

| # | Item | Doc | Needs |
|---|------|-----|-------|
| O1 | **Real-device run of the Android host's Kotlin changes** from PR #153 (`LoamHostService.kt`: the hosting notification's translated labels passed in from the app and its new monochrome small icon; `LoamHotspotModule.kt`: the Wi-Fi station read reporting a wired Ethernet connection) and from the branch after it, plus #153's manifest changes for large screens (`plugins/with-loam-host.js`). They build into the APK; none has run on a phone. | 04, 21, 30 | Hardware |
| O2 | **SQLCipher on a physical phone**: `PRAGMA key`, rekey and wipe with the vendored driver under the embedded Node 18 (S1 below). | 01, 21 §2 | Hardware |
| O3 | **Windows host: durable writes.** Check that the config, the wipe journal and the database survive a crash or power cut on Windows, where file and directory syncing behave differently from Linux and macOS. The known failure (every durable write reported "not durable", because the flush used a read-only handle and a directory handle) is fixed and tested against emulated Windows rules (docs/02, "Durable writes on Windows"); it has not run on a real Windows machine. Even then the rename into place is best-effort on Windows (no directory flush, and Node's rename isn't write-through), so a power cut right after a write can leave the old file; making it durable would need a write-through rename from native code. | 02, 14 | Windows machine |
| O4 | **Native-speaker review of the translations**: 14 of the 15 catalogs are machine-translated; their structure is tested, their quality isn't (D3 below). | 13 | Translators |
| O5 | **Hotspot permissions on real phones**: Android 13+ asks only for Nearby Wi-Fi devices and the manifest caps location at Android 12; Android 12 asks for fine and coarse together. Tried on the API 35 emulator only. Also check whether Play still asks for a location declaration. A side effect to confirm is acceptable: on 13+ the Wi-Fi mode panel can no longer show the network name (that needs location). | 04, 30 | Hardware |
| O6 | **Right-to-left on the host app beyond text**: strings now read and align right to left in ar/fa/ur/prs/ps, but rows and icons are not mirrored. Check on an OEM build too. | 13 | Hardware, translators |
| O7 | **The app's own "Show the hosting notification?" prompt** did not appear on a first start on the emulator (the system dialog asked directly). Check on a phone whether that is intended. | 04 | Hardware |
| O8 | **Template packages still linked through expo-router**: removing the unused Expo template dependencies left reanimated, gesture-handler and worklets in the APK, because expo-router depends on or optionally peers them. Revisit with Expo SDK 58, which also clears the `decode-uri-component` advisory. | 04 | Expo SDK 58 |
| O9 | **A LAN neighbour can still tire the claim and panic limits for a network**: each address is counted on its own now, but the looser per-/64 bound (40 attempts per 5 minutes) can still be used up by one device cycling IPv6 addresses. That is the price of bounding guesses at all; revisit if it matters in practice. | 08, 12 | Decision |
| O10 | **Desktop app on real machines**: CI builds all five installers, and the Linux AppImage is smoke-tested there, but none has been run on a real machine except the Mac arm64 build. Run the Windows installer, the Linux AppImage and `.deb` (with and without a secret service), and the Intel Mac build; drive the real `safeStorage` flow, the firewall prompts, a phone joining and Emergency Reset on every key mode (the checks are docs/21 §5). | 24, 21 §5 | Hardware |
| O11 | **Desktop signing, Windows half**: ~~add the five Apple secrets~~ done 2026-10-22: the Mac builds are signed with the Developer ID certificate and notarized. Still open: create the SignPath Foundation project (`loam`, `release-signing`, `installer`) and add its two secrets. Until then the Windows installer is unsigned and SmartScreen warns. | 24 | Process (owner) |
| O12 | **Desktop: Linux desktops with no tray**: closing the window leaves the network running with no icon to bring it back (a second launch focuses the window). Decide on a fallback (a notice on close, or Quit instead of hide when no tray is available). | 24 | Product decision |
| O13 | **Android host runs on an end-of-life Node (18.20.4)**: the embedded runtime is the @comapeo nodejs-mobile fork at Node 18, which no longer gets upstream security fixes. LOAM's server listens on the hotspot/Wi-Fi LAN through Node's own HTTP parser and core modules, so a future Node CVE there stays unpatched; the fork's releases are packaging work, not a backport commitment. Track the fork for a Node 22 or later (Node 20 reached end of life in March 2026) build, then rebuild the ABI-108 SQLite prebuilds and re-verify the 16 KB alignment check (docs/30) after the bump. | 04, 30 | Decision (owner), upstream fork |
| O14 | **Android display mode: leaving it asks for nothing of LOAM's own.** The in-app press-and-hold calls `stopLockTask()`; whether the phone then asks for its screen lock depends on Android's "ask before unpinning" setting, and nothing asks when pinning was never granted. An in-app device-credential check before leaving is not built. | 04, 21 §3 | Decision, hardware |
| O15 | **Pictures and files are served to anyone who knows the id.** `GET /api/attachments/:fileName` (public-channel files) and `GET /api/avatars/:fileName` don't check that the caller is a participating member; the id (60 random bits) is the only gate, by design. Decide whether a member check is worth its cost. | 12 | Decision |
| O16 | **`loamnet` with `HOST=localhost`**: local links use `127.0.0.1`, but Node may bind `[::1]` alone for that name, so the admin link can find nothing listening. The start-up port check looks at both loopback addresses, so it can no longer reach another program that already held the port; one that takes `127.0.0.1` afterwards still could. | 14 | S |

### Releasing: the checklist

Written for the release after 0.7.0 (27 November 2026) and kept for the ones after it. In order:

1. **Dry-run both tag workflows on `master`** (Actions, "Build APK" and "Build desktop", Run workflow). A
   manual run publishes nothing: the installers are workflow artifacts. Neither workflow has run since
   `v0.7.0`, Electron 45 has never been packaged, and the desktop tests have never run on the Windows runner
   with this month's changes. Fix what fails before any tag exists.
2. **Bump the version**: all 14 manifests (root, `cli`, five apps, six packages, and `expo.version` in
   `apps/app/app.json`) and raise `expo.android.versionCode` above the last release tag's. Rename
   `[Unreleased]` in the changelog and date it. `node scripts/check-versions.mjs --release-tag vX.Y.Z` must
   pass.
3. **Hand checks** (docs/21), above all the two "Updating over the last release" ones: no test covers an
   installed app meeting the new one.
4. **Tag.** Both workflows start on the tag and attach to one Release. The first to finish (the APK, about
   half an hour) creates it with empty notes, published but not "Latest": each release job ends with a step
   that marks the Release as Latest only once all 12 files are attached, so the job that runs second does
   it. Until then the website's download links and the apps' update checks keep pointing at the previous
   release, and they stay there if a workflow fails (re-run the failed job; its release job then finishes
   the marking). That step has never run: after both workflows end, check the Release shows "Latest", and
   if it doesn't, run `gh release edit vX.Y.Z --latest`. To rehearse signing, notarization, attestation and
   the release jobs first, tag `vX.Y.Z-rc.1`: it is published as a pre-release, which is never Latest (so
   the marking step is skipped), and it uses up one `versionCode`, so the final needs a higher one.
5. **Check the Release**: the APK and five installers, each with its `.sha256`, 12 files, and "Latest".
   Check a Mac installer's signature on the app inside it, not on the disk image: electron-builder signs
   and notarizes `LOAM.app`, so `spctl --assess` on the `.dmg` itself answers "rejected" for a good build.
   Mount the image read-only and run `spctl --assess --type execute` and `xcrun stapler validate` on
   `LOAM.app` (0.8.0: "accepted, source=Notarized Developer ID"). `gh attestation verify <file> --repo
   MagicZebraLtd/loam` checks the provenance of the APK and the installers. Paste the changelog section in
   as the Release notes, "Before you update" first.
6. **`npm publish` from `cli/`.** npm has 0.6.0: 0.7.0 was never published there.
7. **Play**: upload the bundle (`loam-host-aab`, a workflow artifact of the tag build). When it is live,
   change the Data safety form to the answers in docs/30 ("Encrypted in transit: Yes").
8. **Website**: it deploys from `master` when something under `apps/site` changed. After the tag, click
   every download on `/desktop` from a clean browser.

### Before 0.7.0

The release checklist. 0.7.0 is released: the signed tag `v0.7.0` was pushed on 27 October 2026 (the
CHANGELOG dates the release 25 October, when the branch was cut). Steps 1 to 3 were done on the
`release/0.7.0` branch; step 4 (npm) is still open, and the rest are the owner's, in order.

1. ~~Merge `feat/llm-providers` and `fix/desktop-first-ci-run`~~ (merged 24 October as #175 and #174;
   `deps/preact-11` went in as #162).
2. ~~Bump every version to 0.7.0 (`versionCode` 13) and date the changelog~~ (on the release branch). After
   the merge: ~~push the signed tag `v0.7.0`~~ (27 October), wait for both tag workflows, then check the
   Release has the APK, the five installers and every `.sha256`, and `spctl --assess` one of the DMGs.
3. ~~Make sure the privacy policy covers the online assistant~~ (both policies dated 25 October; members
   now see the destination in the assistant's chat too).
4. `npm publish` loamnet from `cli/`. npm still has 0.6.0 (checked 7 November 2026), so `npx loamnet`
   installs a release behind the desktop and Android apps.
5. Upload the Play bundle (`loam-host-aab` from the tag build) to internal testing. Make the
   foreground-service declaration and record its video, which needs the phone run. Redo the Data safety
   answers with docs/30 "No telemetry" in hand: the online assistant and linking a network are optional
   paths off the device.
6. The site redeploys from `master` on merge; after the tag, click every download on `/desktop` from a
   clean browser.
7. The hardware runs: O1, O2, O5 and O10 (the checks are in docs/21), plus the host WebView check in P30
   (an encrypted Android network keeps no IndexedDB copy and no HTTP cache; an upgraded phone's old copy is
   deleted on first load).
8. SignPath for Windows (O11) is optional for this release. Decide O12.

## Earlier notes

**Shipped since this list was written** (verified against code 2026-08-15): C1 (per-peer provenance
re-sync), P4 (general @mentions), P10 (join requests), P11 (file attachments, 1 MB), P12 (per-channel
TTL), P13 (lock/pin), P14 (typing indicators), the S5 admin-UI pinned-key field (the L-sized "per-peer
signed authors" half remains), **all** S7 keyed-join surfaces (the last gap, the CLI QR, closed on
`feat/pre-tester-hardening`), D2/P15 (resolved-removed), and the moderation report loop (docs/26 → #109).

Originally the deduplicated, code-verified list of everything not yet built (cross-checked July 2026).
Stale/contradictory doc claims found by the consolidation sweep are in §8. Read `CLAUDE.md` or
`ARCHITECTURE.md` for the built baseline. Per-topic design detail still lives in each row's cited doc.

Size key: **S** ≈ hours–1 day · **M** ≈ days · **L** ≈ 1–2 weeks · **epic** ≈ multi-session/branch.

## Bottom line — where the real, non-stale value is
- **(a) The device-verification last mile** — I1 / S1 / I2, all gated on a physical phone; several are
  *release gates*, not polish.
- **(b) Strategic epics awaiting a product decision** — E2EE (S2), optional authentication (S3), and the
  AT-Proto portable-identity epic (M4 → `docs/23`).
- **(c) The mesh hardware epics** — M1–M3 (need 2–3 radios).
- **(d) Cheap, purely-server LLM wins** — P2/P3 (context bounding + cancellation), S-sized.
- **(e) The offline map renderer** (P8) — the largest single unbuilt product feature, design already written.

---

## 1. Security (ranked for hostile-environment use)

| # | Item | Doc | Size | Needs |
|---|------|-----|------|-------|
| S1 | **On-device SQLCipher runtime verification** — the encrypted arm64 prebuild loads, but `PRAGMA key`/rekey/wipe was never run on physical Node-18 hardware (the MC wrapper even declares `engines: node 20/22`). A **release gate**. | 01,04,21 | S | Hardware |
| S2 | **E2EE for DMs / private channels** (docs/08 Layer 2) — server sees all plaintext; no client-side crypto. Strongest protest-model protection; disables server LLM/search for those convos; bundles into `hardened`. | 07,08,09 | epic | Product decision |
| S3 | **Optional authentication / `identity.mode`** (Better Auth now, atproto later) — enables website/team hosting without touching the anonymous default. | 05 | epic | Product decision |
| S4 | **Mesh delivery-acks.** Convergence rests on TTL/hop/cap only. Design **now decided** (external review): a **hash-lock capability receipt**. The sender commits `SHA-256("loam.mesh.ack.v1"‖msgId‖ackSecret)` in the public envelope, recipient publishes the preimage, carriers verify + delete + gossip. No recipient identity revealed; the sender can only prematurely delete its own message. Ready to build (docs/23 §11). | 16,19,23 | M | — |
| S5 | **Inter-node sync MITM hardening** — unpinned peer keys are TOFU-learned over plain HTTP; `SyncPeer.transportKey` pinning exists in config and the admin-UI pinned-key field has shipped (see "Shipped since" below); longer-term per-peer signed authors. | 08,11,15#1/#6a | S (UI) / L | — |
| S6 | **Sync peer auth: per-member / rotating creds** — only a single shared `sync.token`; revoking one courier re-keys every node. | 16,19 | M | Product decision |
| S7 | **Transport-encryption follow-up** (every join-QR surface carries `#k=` now, see "Shipped since" below) — live re-handshake on a runtime mode flip. | 08,15#5 | S–M | — |
| S8 | **Mesh key lifecycle vs kill switch** — decide per profile whether a panic wipe destroys the `mesh.` keyseed (likely `hardened` → yes). | 16 | S | Product decision |

## 2. Product features

**LLM (docs/06)** — *note: the O(n²) streaming fix and on-device inference are already built (see §8).*

| # | Item | Size | | # | Item | Size |
|---|------|------|--|---|------|------|
| P1 | **RAG over local content** (semantic search; the standout off-grid feature) | L | | P5 | ~~Provider abstraction: OpenAI-compatible + cloud providers~~ (built 2026-10-22, docs/06) | M |
| P2 | **LLM context bounding** — ~~maps the *entire* DM history every turn~~ **PARTLY DONE**: a 40-msg recent-history cap landed (`MAX_LLM_CONTEXT_MESSAGES`, tested). A token budget + summarisation is the remaining fuller version | S | | P6 | Multiple bots/personas; tool use / function calling | M/L |
| P3 | **LLM cancellation** — no stop button. (The cap is built: one reply in flight per user, two per node, `429 assistant_busy`.) | S–M | | P7 | LLM backend health surfaced in the UI | S |
| P4 | Channel participation / `@mention` for the bot (DM-only today) | M | | | | |

**Other**

| # | Item | Doc | Size | Needs |
|---|------|-----|------|-------|
| P8 | **Offline map renderer (MapLibre GL + PMTiles)** — pin-drop location *messages* landed; the visual map + offline tiles are the outstanding half of docs/10. | 10 | L | Product decision (tiles) |
| P9 | **Courier ("data mule") sync** — ad-hoc mutual sync, courier→node push, ring-setup wizard, opt NFC. Phases 1–3 desktop-testable. | 19 | M | Phase 4 device |
| P10 | ~~Private-channel **join-request flow**~~ (shipped, 0.4.0) | 07,15#23 | M | — |
| P11 | ~~Non-image **file attachments**~~ (shipped, 1 MiB) | 07 | M | — |
| P12 | ~~Per-channel retention TTL~~ (shipped; admin-only, can only shorten the node TTL) | 07,12 | S | — |
| P13 | ~~Lock / pin channels~~ (shipped) | 07 | S | — |
| P14 | ~~Typing indicators~~ (shipped) | 07 | S | — |
| P15 | ~~**Web-push / PWA notifications**~~ — **built for what a plain-HTTP node allows (0.6.3):** in-page tone/vibration in the web client (Settings → Notifications) and Android notifications for the host phone's own person (docs/04 "Message notifications"). Real browser notifications for joiners stay impossible without a secure context. | 07,15#22 | — | — |
| P16 | Backup / export / import (team continuity; config-gated, off by default) | 07 | S–M | Product decision |
| P17 | Identity/key verification (safety numbers/QR) — only meaningful post-E2EE/accounts | 07 | M | Dep S2/S3 |
| P18 | In-band mesh contact-request flow (cards are out-of-band today) | 16 | M | — |
| P19 | Group/broadcast sealed fan-out + sealed attachments in the envelope | 16 | L | — |

**Desktop app (docs/24)**

| # | Item | Doc | Size | Needs |
|---|------|-----|------|-------|
| P20 | Windows arm64 and Linux arm64 installers (the SQLCipher prebuilds exist; nothing builds or tests them) | 24 | S | Hardware |
| P21 | A Flatpak (Flathub), Microsoft Store or Mac App Store build. The Mac App Store's sandbox would stop the app serving the LAN. | 24 | M–L | Product decision |
| P22 | Translations of the host shell (English only; strings are in one table, `src/renderer/lib/strings.ts`) | 13,24 | M | Translators |
| P23 | A guided hotspot step in the app (today the app shows the address and the website's /desktop page explains the OS hotspot; there is no cross-platform hotspot API) | 24 | M | Product decision |
| P24 | Encrypt pictures, files and avatars on the host (the same gap as the CLI and Android) | 24,25 | M | None |
| P25 | Smoke-test the packaged macOS and Windows apps in CI (only the Linux AppImage is today), and run `node-controller.real.test.ts` there (it skips because `native.mjs` runs after the tests). The Windows ASAR-integrity fuse is unverified. | 24 | S | CI runners |
| P26 | Desktop: a node whose close times out (10 s) is now reported (`stop_timeout`) and never booted over, and the server destroys its connections on close so it should not happen; what remains is a node whose `close()` itself never resolves (an onClose hook that hangs), which only Quit ends. | 24 | S | None |
| P27 | ~~Desktop: "Start a new network" destroys the device secret before emptying the folder; files Windows still holds open leave the network record behind, and the next start mints a new key over the leftover database and reports it locked (recoverable by running it again). Empty the folder first, then the secret, then the record.~~ (fixed: the discard writes a `discardPending` mark into `desktop.json` before its first destructive step, and a launch or Try again finishes the discard before anything boots; the record goes last, with the mark) | 24 | S | None |
| P28 | Desktop: `LOAM_DB_KEY` passes through `process.env` for the length of a boot, so a Chromium helper spawned in that window inherits it. Hand the key to `startEmbeddedServer` as an option instead (a server change shared with the Android launcher). | 24,04 | S | None |
| P29 | Desktop on Ubuntu 24.04+: confirm the AppImage sandbox failure on a real desktop and either ship an AppArmor profile with it or keep pointing people at the .deb | 24 | S | Hardware |
| P30 | ~~Android host: the WebView's IndexedDB copy of the host's own view sits outside the database's key, as the desktop's did~~ (shipped, 0.7.0: `apps/app/src/app/index.tsx` injects `window.__loamHostNoLocalCache` beside the host token on every encrypted network and turns the WebView's HTTP cache off; the client deletes a copy an older version wrote; docs/04). Still open: test the host's WebView on a device. | 24, 04 | S | Hardware |

An auto-updater is deliberately not on this list: the app never checks by itself (LOAM phones nowhere); Check for updates is tap-only.

## 3. Opportunistic mesh / transport (hardware epics)

*(Phases 0–2 + v2 secure addressing are built & tested.)*

| # | Item | Doc | Size | Needs |
|---|------|-----|------|-------|
| M1 | **Phase 3 native transport finish** — Kotlin BLE + Wi-Fi Aware scaffolded; it compiles into every APK but has never run against radios: Wi-Fi-Aware data-path handshake + port-exchange, the unimplemented BLE chunked fallback (`sendBlobFallback` throws), real-device fixes. | 16,17 | epic | Hardware (2–3 phones) |
| M2 | **Phase 4 background duty-cycling + battery** — PendingIntent discovery, burst-scan/back-off, Doze-aware. "Where Briar stalled." | 16 | epic | Hardware |
| M3 | **Phase 5 LoRa fixed relays** (Pi + LoRa hat; framing/bandwidth for the existing sync protocol) | 16,11 | epic | Hardware |
| M4 | **AT-Proto-inspired portable identity + signed user repos**, the largest remaining epic. Plan of record **`docs/23`, revised after review round 1** (per-device operation logs, genesis-doc identity + off-grid recovery/freshness limit, fork-freeze-at-ancestor, publication as an explicit feature). One product call is open, identity **Option A (portable pseudonym + encrypted backup) vs B (recovery-key hierarchy)**, then a revised Phase 0 spike. | 22,23 | epic | Product decision |

## 4. Correctness / robustness

| # | Item | Doc | Size |
|---|------|-----|------|
| C1 | ~~**Channel metadata doesn't re-sync after first import**~~ (shipped with per-peer provenance, see "Shipped since" below) — a rename/archive on A never reaches B. A first attempt (newer-wins merge keyed on a new `ChannelSchema.updatedAt` + archived-in-digest) was built and then **reverted** after sub-agent review: channel ids are human SLUGS, so two nodes' independently-created same-named channels — notably the default `general`/`announcements` (fixed ids + fixed `createdAt` on every node) — collide, and newer-wins let one node's admin edit clobber a peer's *distinct* channel (archive then blocks message import there); peer `updatedAt` was also unbounded, so an off-grid clock-drifted peer wins uncorrectably. Correct fix = per-channel **provenance** (only update channels actually imported from that peer, never local/default ones) + **clamp** peer timestamps to now. Multi-node-sync only. | 11 | M |
| C2 | **Sync deletes/moderation don't propagate** (tombstones only stop local re-import) — by-design v1, real limit for a moderated mesh | 11,12 | M |
| C4 | **Android: a new network cut off between its mode write and its stored operation.** `prepareNewNetwork` (`apps/app/src/lib/new-network.ts`) writes the new encryption mode and the launcher's hint before it stores the new-network operation. If Android kills the app between those (a few file and SecureStore calls), or in a rollback after the operation is removed and before the mode is put back, the next launch offers Continue for the OLD network under the NEW mode: under "Private and short-lived" the launcher deletes the old database and boots the old name and settings on an empty network; under another mode the host lands on the unreadable or plaintext screen. The host had held to erase that network, so nothing they wanted is lost, but the settings are the old ones. Found by review on 2026-12-05 with a test that shows it; not fixed then, because the fix reorders the most delicate writes in the app and none of it can run on a phone here. Fix: put the target mode in the `loam.newNetwork` record, store that before the mode item changes, have `restorePendingNewNetwork` write the mode and hint from it, and in a rollback put the mode back before removing the record. | 04 | S |
| C6 | **Android: a stored passphrase whose removal fails or never answers.** A reset and a new network clear the passphrase saved "for the next start" as a best effort, waited for at most 1.5 s. If the Keystore refuses the delete, the passphrase survives and a resumed passphrase-mode start can still use it without asking; if the delete never answers, it keeps the passphrase lock, and the next key request waits behind it until the app is restarted. Both need a Keystore that fails for that one item while its other calls work, which has not been seen. Raised in review of #208 (2026-12-05) and left: the fix changes how the key resolver takes its lock, on code that can't be run on a phone here. Fix: resolve a non-passphrase key outside the passphrase lock, and have the resolver ignore a stored passphrase for the rest of the launch once a clear of it was not verified. | 04 | S |
| C5 | **A browser tab left open from 0.8.0 keeps two old behaviours until it is reloaded**: a reaction retried after a lost answer flips, and a reconnect whose resume failed sends requests the node now refuses with 401 (it used to answer them as a stranger). Both end at the next reload. | 08,20 | - |

*(Resolved & excluded: QR-ECC ceiling, foreground wake-lock timeout, SW network-first, setupCode-PATCH, unbounded maps, **C3 attachment-retry — BUILT: `addMissingAttachment` + `retryMissingAttachments` with backoff/max-age/starvation-fair per-pass cap, wired to the reaper timer, tested in `db.test.ts`**.)*

## 5. Test debt

| # | Item | Doc | Size |
|---|------|-----|------|
| T1 | **WS-event reducer + reconnect/backoff untested** — still inline in `app.tsx` (the pure helpers are extracted/tested) | 15#17 | M |
| T2 | Client wipe-event e2e; avatar-contrast multi-seed sweep; QR multi-block golden matrix; schema-refinement unit tests | 15#19 | M |
| T3 | On-device `__loamOnDeviceChat` / llama.rn path — device-only (docs/21 manual checklist, not CI) | 15#15,21 | Hardware |

*(Resolved & excluded: LLM streaming tests, markdown-img XSS, i18n canonical error-code list, reaper fake-timers.)*

## 6. Tech debt

| # | Item | Doc | Size |
|---|------|-----|------|
| D1 | `app.tsx` still ~2,700 lines (down from ~5,400; conversation panes, error banner/boundary, admin panels etc. now in `src/components/`) — remaining extraction is lower-ROI now | 15#21 | M |
| D2 | ~~Dead `notifyIfHidden` can never fire~~ — **removed** (in-app toast is the signal; OS push for the Android host stays P15) | 15#22 | S |
| D3 | Native-speaker review of the 14 machine-translated i18n catalogs (structure tested, quality not) | 13 | ongoing |

## 7. Infra / device-verification

| # | Item | Doc | Size | Needs |
|---|------|-----|------|-------|
| I1 | **On-device runtime verification checklist** (docs/21 last mile): LLM load/switch/delete/timeout/GPU-honesty; SQLCipher persistent/passphrase/ephemeral/rekey; wipe-under-process-kill; locked-DB recovery; two-phone hotspot; mesh Phase-3 transfer | 21,04,17 | M | Hardware |
| I2 | `react-native-webview` 13 → 14 (pinned `13.16.1`) — needs v14 event-type annotations + device verify | 15#13 | S | Hardware |
| I3 | Device-tested **signed** release + securely backed-up production keystore *(signing infra now built + verified — remaining: a released, installed, verified signed build)* | 15#25,04 | S | Process |
| I4 | 32-bit `armeabi-v7a` Android support (arm64-only today) | 04 | S–M | Hardware |
| I5 | **`@noble/*` 2.x crypto migration** — blocked: 2.x needs Node 20.19+ & is ESM-only, but the embedded host is Node 18; also needs a security-reviewed `@loam/crypto` migration, not an auto-bump. Deferred in `dependabot.yml` (major ignored); revisit when the embedded runtime moves off Node 18. (The small `@noble/curves` 1.9.4→1.9.7 bump is done.) | 23 | M | Runtime move |

## 8. Stale / contradictory doc claims (to correct)

Flagged by the consolidation sweep, verified against code. **All corrected on this branch:** #1 (docs/06 —
streaming + context bullets), #2 (docs/13 — RTL audit is done), #3 (docs/16 — sealed tombstones DO share
`addTombstone`/the horizon GC, verified), #4/#5 (docs/12 — sync peer-auth + Android encryption). #6 is not
a doc claim: `notifyIfHidden` is genuinely inert (it only fires an OS notification, and
`Notification.requestPermission()` is never called) — that's the D2 dead-code / P15 web-push item, left as-is
(removing it is a no-op cleanup; wiring it is the P15 feature, which needs care on insecure-context LAN).
1. **docs/06** "Current state" still describes the O(n²) per-token rebroadcast, calls `StreamEvent` "tested but never used," and `runInference` a "graceful stub." **All built:** `broadcastStreamEvent` emits `start/delta/end/error` (`app.ts:3983-4003`); `on-device-llm.ts` fully wires `llama.rn`. Only device *runtime* verification remains.
2. **docs/13 §6** "RTL layout audit (still needed)." **Done:** `global.css` uses logical properties throughout, zero remaining physical directional props.
3. **docs/16 §5 deviation 5** "expired-sealed tombstones aren't horizon-GC'd." Likely stale after the `pruneTombstonesHorizon` landing — confirm sealed tombstones are covered, then strike.
4. **docs/12 §6** "There's no peer authentication yet" for sync — **contradicts** the shipped `sync.token` bearer auth.
5. **docs/12 §1** "on-device DB encryption isn't available on Android yet" — **contradicts** docs/01/04 (ships, pending device verification).
6. **docs/15 #22** the `SERVER_URL_KEY` "read but never written" claim. Re-checked 7 November 2026: it still
   holds. `transport.ts` and `app.tsx` read and remove `loam.serverUrl`, and nothing in `apps/client/src`
   writes it (an earlier note here said otherwise).

## 9. Codebase-sweep findings — 2026-07-31 (open items)

Adversarial read-only sweep of server + client + Android. Verdict: **no critical/high on the host side;
ship-quality.** The three safe, verifiable findings were fixed on `feat/test-debt-and-polish` (keep-awake
shared-tag race, desktop Enter-to-send, shadow-ban attachment defense-in-depth). The rest are recorded here.

**Server — need a policy decision (a budget/cap number), so deferred to the owner:**
- ~~**SW1 (LOW–MED)** Transport-tunnel requests bypass the tighter per-route rate limits (they hit the global
  300/min via the internal `allowList`), so avatar/attachment/mesh/search caps don't apply under the tunnel.~~
  **DONE**: every per-route `config.rateLimit` (avatar and attachment uploads and reads, search, sync, mesh,
  claim, panic) sets `allowList: () => false`, which overrides the global limiter's tunnel exemption for that
  route (`rate-limit.ts` merges the route's options over the global ones), and `semanticRateLimit()` bakes it
  in. The open question left is the reverse one: in `required` mode the outer tunnel request is charged to the
  global 300/min, so a client's whole API budget is 300 requests a minute (review 2026-11-07).
- ~~**SW2 (LOW)** Stored `MessageBodySchema` is uncapped, so a hostile *sync peer* can push ~8MB bodies.~~
  **DONE**: imported bodies over **256KB** (`maxSyncImportBodyBytes`) are skipped on the sync-import path;
  the stored schema stays uncapped so long local LLM replies round-trip. Tested (docs/11).

**Android host — device-specific, needs on-ROM testing (don't change the working join flow blind):**
- ~~**HW1 (MED)** `lanAddresses()` excludes any `bridge*`/`dummy*`/`veth*` interface, but some ROMs bridge
  tethering onto `bridge0` → the join QR silently falls back to the `192.168.49.1` guess and nobody can join.~~
  **DONE (2026-09-28)** — and the premise was worse than HW1 said: Android assigns the hotspot a *random*
  address per start, `192.168.49.1` is Wi-Fi Direct's, so the "guess" never worked on any phone. The host now
  discovers the hotspot's address natively (docs/04 "The Step-2 address"); `bridge*` is no longer excluded
  anywhere. **Confirmed on the Galaxy S25 Ultra** (2026-09-28: Step 2 resolved to `10.80.217.150`, a second
  phone joined). A Pixel (`wlan1`/`ap0` naming) is still untested.

**Mesh Phase 3 (native, documented-unverified — for the 2-phone device-test session):**
- **PH1 (HIGH, deterministic)** BLE legacy advertisement overflows the 31-byte cap (128-bit service UUID +
  service data) → every advertise fails `ADVERTISE_FAILED_DATA_TOO_LARGE`, node never discoverable. Fix =
  service-data only (drop `addServiceUuid`) or extended advertising. `MeshBleController.kt:118`.
- **PH2** Mesh hint stored UTF-8 but reported hex → group-hint gating never matches (`MeshAdvertCodec.kt`).
- **PH3** `getCapabilities`/`getMissingPermissions` construct + cache radio controllers despite a
  "side-effect-free" contract (`LoamMeshTransportModule.kt:66`).
- **PH4** Wi-Fi Aware state receiver tears down a healthy session on any state change, not just unavailable
  (`MeshWifiAwareController.kt:285`).
- **PH5** `sendBlob` may pair a `PeerHandle` with the wrong discovery session (publish vs subscribe) →
  data path never resolves (`MeshWifiAwareController.kt:505`).
- **PH6** Launcher ignores `loam-mesh-started {ok}` → marks mesh live even if native `start()` failed
  (`mesh-courier.ts:68`); **PH7** optimistic `sent.add` before ack can strand a blob if no ack arrives
  (`main.js:462`). Plus assorted nits (executor dead-code, `RECEIVER_EXPORTED` flag, invalid
  `fullBackupContent` value).

**Misc low/nit (client + host):** ~~`notifyIfHidden` is dead~~ (removed, D2); `stopHostService` exported but never called (no "stop hosting" affordance); `.tmp-*`
model-store files can leak on a crash mid-save; an `'aborted'` download shows no UI feedback; Settings join-QR
lacks a `role="img"`/label. None are defects; all cheap if picked up.
