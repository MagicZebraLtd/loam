# 04 — Android host app (React Native)

> **Status: RUNS ON-DEVICE ✅ + HOTSPOT JOIN UI ✅.** Landed on `feat/android-host-runnable`: a
> release APK boots the **real embedded LOAM server** inside `@comapeo/nodejs-mobile-react-native`'s
> Node 18 and shows the **LOAM web client in a WebView** — verified on an arm64 API-35 emulator.
> On-device proof: `Server listening on 0.0.0.0:3000`, `GET /api/config` → 200 (session minted),
> `POST /api/messages` → 201 with read-back, and the client rendered live (channels, DMs, avatars,
> "live" WS badge). DB uses plain **better-sqlite3** (unencrypted) via the digidem ABI-108
> android-arm64 prebuild (now vendored in-repo; SQLCipher encryption at rest ships too — see below). Then on `feat/android-hotspot-join`: a **`LocalOnlyHotspot` native module**
> (`apps/app/modules/loam-hotspot`, Kotlin via the Expo Modules API) plus a **host menu** (Invite people, Encryption, AI assistant, rules, privacy, About, Emergency reset)
> above the WebView that opens a modal rendering the two-step QR join flow (`HostShareOverlay` →
> `HostPanel`). Emulator-verified (arm64 API-35): LOAM still loads, the bar's button opens the modal,
> tapping it prompted for `ACCESS_FINE_LOCATION` then `NEARBY_WIFI_DEVICES` (today API 33+ asks for
> `NEARBY_WIFI_DEVICES` alone, see the permission list under LocalOnlyHotspot below), and `startHotspot()` runs.
> This emulator's virtual WiFi actually supported LocalOnlyHotspot, so the **happy path** rendered —
> "Host running", Step 1 with a real SSID/password (`AndroidShare_1065` / a generated passphrase) +
> WiFi QR, and Step 2's LOAM-URL QR (at the time a fixed `192.168.49.1` — wrong, see **The Step-2
> address** below); Done closes back to the WebView.
> Graceful degradation (permission denied / no SoftAP / a callback that never fires) is code-complete
> — `requireOptionalNativeModule` for unlinked runtimes, a native reject on `onFailed`/`SecurityException`,
> a 20s JS start-timeout, and an error message in Step 1 while Step 2's QR stays — but wasn't the path
> this emulator took. The full two-phone join (a second device scans Step 1, connects, scans Step 2) was
> the **physical-device** test; it passed on a Galaxy S25 Ultra on 2026-09-28, once the Step-2 address was
> discovered rather than assumed (docs/25 §9, HW1). See
> **[Runnable build](#runnable-build)** below for exact commands. **Follow-ups:** on-device verification of
> encryption at rest (it ships, see docs/01); 32-bit `armeabi-v7a`; raising `@loam/qr` capacity for long creds.
>
> Earlier status (kept for context): `apps/app/scripts/bundle-server.mjs` esbuild-bundles the real
> server (`apps/server/src/embedded.ts`, a TLA-free, env-driven CJS entry) →
> `nodejs-assets/nodejs-project/loam-server.js` + a copy of the built web client. Plus a
> dependency-free `QRCode` and a `HostPanel` implementing the two-step join flow (now unused by the
> home screen, which shows the WebView; kept for the hotspot UI follow-up). Caveat: `@loam/qr` tops
> out at version 6-H (~58 bytes) — fine for real LocalOnlyHotspot creds but a long SSID+password can
> overflow; raising QR capacity is a `packages/qr` follow-up.

## Runnable build

The `apps/app` Expo app builds an installable Android APK that runs the embedded server + WebView.

### Prerequisites
- Node `24.15.0`, pnpm `10.30.2` (repo pins). A real JDK (Android Studio's JBR:
  `/Applications/Android Studio.app/Contents/jbr/Contents/Home` on macOS — a bare JRE fails "No Java
  compiler found"). Android SDK with platform-tools + NDK r27+ (16KB page alignment). `ANDROID_HOME`
  set; `adb`/`emulator` on `PATH`.

### Build the APK (reproducible)
**Shortcut:** `pnpm --filter app apk` runs every step below in one go (auto-detecting the Studio
JDK/SDK on macOS) and copies the result to `apps/app/loam-host.apk`. The manual steps:
```bash
pnpm install                                   # nodejs-mobile's postinstall is (correctly) blocked by pnpm
pnpm -r build                                  # builds packages + server + web client (client dist is bundled)
pnpm --filter app fetch:native                 # places BOTH SQLite android-arm64 prebuilds (vendored, sha256-checked)
pnpm --filter app bundle:server                # esbuild → nodejs-assets/nodejs-project/{loam-server.js,client,main.js,...}
cd apps/app
export ANDROID_HOME=$HOME/Library/Android/sdk
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
CI=1 npx expo prebuild --platform android --no-install --clean   # generates android/ (gitignored)
cd android
./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
# → app/build/outputs/apk/release/app-release.apk (signed with the debug keystore unless you set up signing below)
```

Order matters: `fetch:native` must run before `bundle:server`, which **fails** if either SQLite prebuild
(plain or SQLCipher) is missing from the embedded project — an APK without the SQLCipher driver would
lock every encrypted node. `LOAM_ALLOW_MISSING_NATIVE=1` skips that check for a desktop-only smoke bundle
(never for an APK). `pnpm --filter app apk` also materialises llama.rn's prebuilt native libs, which a
plain `pnpm install` may skip.

**Stale-prebuild guard.** `android/` is generated and gitignored, so a direct `./gradlew` on an old one
would ship its old manifest. The config plugin stamps `android/loam-prebuild.sha256` (a hash of `app.json`
+ `plugins/*.js`) at prebuild and adds a Gradle check that fails `preBuild` when they no longer match.
A unit test parses the Groovy hashing back out and checks it against the JS; set
`LOAM_GRADLE_GUARD_TEST=1` (with `gradle` on PATH or `LOAM_GRADLE=<path>`) to also run the guard under a
real Gradle against a JS-written stamp (~15–30 s, so not in CI).
Regenerate with `CI=1 npx expo prebuild --platform android --clean` (the `apk` script always does);
`-PloamSkipPrebuildCheck` bypasses it for local native debugging only.

Install on a device/emulator: `adb install -r app/build/outputs/apk/release/app-release.apk`, then
launch it. First cold start takes ~1 minute (asset copy + first `require`); the screen shows
"Starting host…" until the server answers, then swaps to the WebView.

### Signing the release APK

By default `assembleRelease` signs with Android's **debug** keystore — fine for `adb install`, but
that key is regenerated per machine, so it can't sign durable updates (Android requires every update
to be signed with the same key). To sign with a real, stable key:

```bash
pnpm --filter app keystore     # creates apps/app/release.jks + keystore.properties (both gitignored)
pnpm --filter app apk          # now signs the release APK with that key
```

`plugins/with-release-signing.js` injects the release `signingConfig` at prebuild **only when
`apps/app/keystore.properties` exists** — with no keystore it's a no-op (and warns once), so the
debug-signed build above keeps working. The build script is stricter: `pnpm --filter app aab` **refuses**
to build without a keystore (Play rejects a debug-signed bundle, and it sets
`LOAM_REQUIRE_RELEASE_SIGNING=1` so the plugin fails prebuild too), and `pnpm --filter app apk` prints a
loud debug-signing banner unless acknowledged with `--debug-signed` or `LOAM_ALLOW_DEBUG_SIGNING=1`.
A debug-signed APK can't update a release-signed install, and each machine's debug key differs. The
tag-triggered `build-apk.yml` job fails outright without the keystore secret; it runs `aab`, attaches the
APK to the GitHub Release and uploads the bundle as the `loam-host-aab` workflow artifact. Tags are
`vX.Y.Z`, or `vX.Y.Z-rc.N` / `vX.Y.Z-beta.N` for a pre-release (same gates and AAB, published as a GitHub
pre-release); `versionCode` must beat every earlier release tag's, pre-releases included. `release.jks` and `keystore.properties` are gitignored; **back them
up** (losing the key means users must uninstall before they can update). For Play Store distribution,
enable Play App Signing and treat this key as the upload key. See `keystore.properties.example` for
the file format if you'd rather supply your own key than generate one.

> **Installing to a phone (not the emulator):** `adb` must list the phone. Enable **Developer
> options** (Settings → About → tap Build number 7×) → **USB debugging**, accept the *"Allow USB
> debugging?"* prompt, and use a **data** cable set to *File transfer*. If both a phone and the
> emulator are connected, target the phone: `adb -s <serial> install -r …` (serials from `adb devices`).

### Hosting from a phone — the two-step join & its gotchas
The host runs a `WifiManager.LocalOnlyHotspot`. Joiners **Step 1** scan the WiFi QR to connect, then
**Step 2** scan the URL QR to open LOAM. Real-world gotchas:

- **Don't turn on the phone's own WiFi hotspot / tethering.** Android allows a device to run *either*
  its personal hotspot *or* a LocalOnlyHotspot, not both — enabling the system hotspot tears LOAM's
  down. The host may stay **connected to a WiFi network** (station mode) while hosting; that's fine.
- **Keep the LOAM app in the foreground.** A `connectedDevice` foreground service (`LoamHostService`:
  a "LOAM is hosting" notification + a partial wake lock) keeps the host running with the screen off, but
  API 31+ refuses to *start* one from the background, and the ~80 s cold start makes that likely. So the
  app re-asserts it (`ensureHostService`, idempotent) on `ready`, whenever the app returns to the
  foreground, when the Share overlay opens and when the hotspot comes up. `POST_NOTIFICATIONS` is asked
  once, while the app is in the foreground and before the first start; denying it only hides the
  notification (the overlay says so) and never blocks hosting. Screen-on + app-open is still the most
  reliable state; the FGS path is not yet device-verified.
- **The Step-2 address.** Android assigns a LocalOnlyHotspot a **random** IPv4 address —
  a /24 in 192.168.0.0/16, 172.16.0.0/12 or 10.0.0.0/8 (the /8 ~94% of the time since Android 16), host
  part never .0/.1/.255 (`packages/modules/Connectivity`, `PrivateAddressCoordinator`). AOSP keeps it
  sticky within one phone boot (`requestStickyDownstreamAddress`), so app relaunches, APK updates and the
  restart after a reset keep the same address; a phone reboot, an upstream-prefix conflict or a
  network-stack restart can bring a new one (read from AOSP, not yet confirmed on a phone, Samsung
  included). Everything a joiner holds is keyed to the origin (`http://<address>:3000`): its identity
  token, its pin, its IndexedDB copy and its cookie. After an address change members come back as new
  people, and the old origin's copy stays in their browser where no later reset reaches it. There is no fixed
  gateway: `192.168.49.1`, which 0.4.0–0.5.0 hardcoded, is reserved for **Wi-Fi Direct** group owners, so a
  joiner got `ERR_ADDRESS_UNREACHABLE` (Galaxy S25 Ultra, 2026-09-28). No API hands an app the hotspot's
  address, so the native module **discovers** it: `hotspotAddressCandidates()` enumerates every
  (interface, IPv4) pair with two hints — `upstream` (the interface belongs to a network the phone is a
  *client* of, per `ConnectivityManager`, i.e. home Wi-Fi / mobile data / VPN, never the SoftAP) and
  `preexisting` (the address already existed just before `startLocalOnlyHotspot`) — and
  `src/lib/hotspot-address.ts` scores them (new-since-start +4, SoftAP-like name `swlan0`/`ap0`/`wlan1` +3,
  pre-existing −4, private ±1; ≥3 wins). Belt and braces, all automatic: (1) the Wi-Fi *client's* own
  address per `WifiManager` (DHCP/connection info) is ruled out independently of `ConnectivityManager`, and
  a failed native check reports `upstream: null`, never "cleared"; (2) the launcher's `loam-hostinfo`
  carries `interfaces: [{name,address,prefixLength}]` — a second enumeration path to the same kernel data
  (the embedded Node *can* see the AP interface; the older note that it couldn't was wrong) — merged in with
  its own pre-start snapshot (`mergeHotspotCandidates`); (3) a **connected joiner confirms** the interface:
  the launcher polls `GET /api/host/clients` (launcher-only: loopback + host token, like the mesh bridge,
  but not gated on mesh, and exempt from the `required`-mode session gate like the bridge) for the distinct
  peer addresses of admitted WebSockets that are neither loopback nor one of the host's own interface
  addresses (a browser on the host phone opening the hotspot URL is not a joiner), and a candidate whose
  subnet contains one wins outright — proof, not inference (only among *eligible*
  candidates: a laptop on the host's home Wi-Fi never promotes that upstream interface); Step 2 then shows
  **"N devices connected"**, the one signal that the whole path works; (4) when the native check positively
  ruled the phone's own networks out and exactly one private, not-pre-existing candidate is left, it is
  taken even under an unfamiliar interface name. Anything the launcher can't tell (`rndis`/`usb`/`ncm`
  USB tethering, `bt-pan`, `p2p*` Wi-Fi Direct, tunnels, cellular) is never a candidate. `use-hotspot.ts`
  probes on a burst (0 s … 20 s, the AP gets its address a moment after `onStarted`), then every 5 s for
  the first minute, then every 15 s, and re-decides at once when the launcher reports new interfaces or
  joiners; each decision change is one `[loam-hotspot]` line in logcat. Step 2 shows **"Finding the
  hotspot's address…"** until a pick exists, and if none does, the manual route: on the joining phone, the
  hotspot's Wi-Fi details → **Gateway**/Router address (the hotspot's DHCP advertises the host as the
  router) → `http://<gateway>:3000#k=…` (the key fragment is shown), plus a "this host's addresses" line
  (`interface address`).
- **Client isolation.** A few hotspot stacks isolate connected clients from the host; if every
  address fails despite a good WiFi connection, that's the likely cause (device-dependent).

### Hosting modes: hotspot or the phone's Wi-Fi
The Invite people overlay opens with a two-option control, **Hotspot** / **Wi-Fi**, that picks how people
join:

- **Hotspot** (the default) is everything described above: the phone brings up its own
  LocalOnlyHotspot, which needs no router and no internet. It is the default because LOAM is built for
  places without infrastructure.
- **Wi-Fi** hosts on the Wi-Fi network the phone has already joined (home, office, an event's router).
  No hotspot starts, and anyone on the same network scans a single URL QR ("Join on this Wi-Fi"); there
  is no Step 1. On an Android laptop docked on Ethernet with no Wi-Fi, the same mode hosts on the wired
  network: the card then reads "Join on this network" and names the connection as wired.

The choice is persisted in `expo-secure-store` under `loam.hostMode` (`src/hooks/use-host-mode.ts` over
the pure, tested `src/lib/host-mode-store.ts`), beside the DB-encryption mode selection; a missing or
unknown value means Hotspot. Switching is live: choosing Wi-Fi releases a running hotspot
(`shutdownHotspot`), and choosing Hotspot starts one through the usual permission flow. Opening the
overlay starts the hotspot **only** when the persisted mode is Hotspot, and not before the stored value
has loaded, so a Wi-Fi host never flashes a hotspot or its permission prompt. The foreground host
service (`ensureHostService`) runs in both modes: in Wi-Fi mode it is asserted as soon as the overlay
opens or the mode switches, since there is no hotspot start to wait for.

**No location permission in Wi-Fi mode.** Nothing in this mode asks for one. The overlay reads the
phone's Wi-Fi state with a new native call, `wifiStationInfo()` → `{ connected, address, ssid, wired }`
(`LoamHotspotModule.kt`; `readWifiStationInfo()` in `modules/loam-hotspot/index.ts` resolves
`{ connected: false }` on any failure and never rejects), on open and every 5 s while the overlay is
showing. `connected` is true when *any* network the phone holds has `TRANSPORT_WIFI` (not only the default
one: on a router with no uplink Android keeps mobile data as the default network while Wi-Fi stays up), or
WifiManager reports a DHCP address; `wired` is true when any network it holds has `TRANSPORT_ETHERNET` (a
laptop's own port, a USB adapter). The network name is best effort: Android redacts it to
`<unknown ssid>` unless location permission was already granted. Below API 33 an earlier hotspot start may
have granted it; on API 33+ the app never holds location (the manifest caps it at API 32), so there the
name is never known. The panel shows "Network: <name>" only when it can, and otherwise says "the Wi-Fi network this phone is
on".

**The advertised address** comes from `pickWifiAddress` (`src/lib/host-mode.ts`, unit-tested), in order:

1. the native station address, the one the router's DHCP gave this phone (`WifiManager.dhcpInfo` /
   `connectionInfo`, the same `stationAddresses()` the hotspot picker uses to rule the station out);
2. else, while Android reports **no** Wi-Fi network: a launcher-reported wired adapter (`eth*` or `en*`;
   `usb*` and `rndis*` are deliberately excluded, since on a phone they are the USB-tethering downstream,
   reachable only by the tethered computer) with an RFC 1918 address, or, when the native read says a wired
   network exists but the launcher names its interface differently, `preferredLanAddress` over the
   launcher's private, non-cellular addresses; else nothing;
3. else (on Wi-Fi, or before the first native read) a launcher-reported `wlan<N>` interface with an
   RFC 1918 address (lowest N first), from `loam-hostinfo`'s `interfaces`;
4. else a wired adapter as in 2;
5. else `preferredLanAddress` over the launcher's private addresses, skipping any on a cellular, tunnel or
   tethering interface (carriers hand out 10.x addresses too, so "private" alone isn't enough).

With Wi-Fi off and no wired adapter — even with a VPN tunnel (`ipsec<N>`, `tun*`…), the phone's own
tethering hotspot or a stale AP interface around — there is no URL and no QR: the card says "Connect this
phone to Wi-Fi or a wired network first", plus any other addresses as "also at". When the address is a
wired adapter's (`WifiJoinDisplay.wired`), the status pill reads "Hosting on a wired network" and the card
names the connection as wired instead of showing a Wi-Fi name. "N devices connected" works in both modes
and remains the proof that the path works.

**Joining needs an encrypted connection.** Every network the app hosts requires transport encryption
(main.js sets `LOAM_REQUIRE_TRANSPORT_ENCRYPTION=1`; docs/08), so a browser that opens the bare address
gets the web client's "scan the join QR" screen. This guarantees encryption, not admission: the host key is
public, and who may join is the network's join setting. The share screen therefore never prints a bare
address: under each QR it prints the whole join link, `#k=…` fragment (and invite code) included,
selectable, with a "Share or copy the link" button (React Native's `Share`, whose sheet includes Copy) for a
laptop or a phone that can't scan; the "also at" line writes each other address the same way
(`alternateJoinUrls`), as the manual Gateway route already did. Display mode shows the codes with no
link under them (too long to type off a poster). A member who had joined by typing the address before this
was enforced gets a new identity once they scan: the old one lived in a sign-in cookie, which a sealed
session never accepts (docs/20).

**Client isolation.** Guest, hotel, café and campus networks often stop devices from reaching each other,
so a joiner there gets a connection error even with a correct address. The Wi-Fi card says so in one
line and points to Hotspot, which doesn't depend on the network's policy.

**Verification status.** The Kotlin compiles (`:loam-hotspot:compileReleaseKotlin`), and the JS side's
parsing, address choice, panel projection and persistence are covered by `host-mode.test.ts` and
`host-mode-store.test.ts`. It has not yet been run on a physical phone: the station read, the SSID
redaction behaviour, the wired flag (a laptop on Ethernet) and the no-internet-router case all need a
device test.

### When the server can't start

`embedded-main.ts` never calls `process.exit`: under nodejs-mobile Node shares the Android app's process, so
exiting closed the whole app before the host screen could say why. A failed boot is reported over the bridge
(`boot_failed`, or a typed recoverable code) and the runtime stays up. A port another app already holds is
`port_in_use`: `startEmbeddedServer` closes everything it opened, the host screen explains in the phone's
language, and Retry re-runs the launcher's boot in-process (the same `loam-db-unlock` path as the encryption
retries). Readiness comes only from the server's in-process `__loamReportBootReady`, never from an HTTP answer
on `127.0.0.1:3000`, which another app could give; main.js keeps a 5-minute `boot_timeout` watchdog, retired by
any reported failure. `resolveDbEncryptionAndBoot` arms a fresh one on every attempt that loads the server,
and the `loam-db-start-fresh` listener arms none of its own: one armed after a start-fresh that ends locked
would report `boot_timeout` five minutes later over the lock screen's details. For the same reason main.js sends no host-token request (`meshRequest`: the mesh bridge,
`/api/host/*`) until that signal has arrived, so a squatter on the port never sees the token.

Once that signal has arrived the launcher never runs its key-resolution-and-boot pipeline again in that
process (`mayRunBootPipeline` in `db-key-gate.js`, checked by `bootWithWipeResume` and the start-fresh
listener). A new encryption mode picked in Encryption settings on a running network writes the start-fresh
marker and waits for the next app start, as the screen says. Running the pipeline live would have applied
the new mode's boot decisions under the open database: Ephemeral deleted `loam.db` and the media folders at
once, and Passphrase dropped the host screen to Locked while the network kept serving.

The recovery screens speak the host's language: the launcher and the server report boot errors and notices
in English, with a code, and the host screen shows the catalog text for the code (`src/lib/boot-messages.ts`;
a `db_encryption_locked` report also carries `reason`, `no_key` for the usual passphrase prompt) and keeps
the English behind a Details disclosure (`components/boot-details.tsx`), as the desktop host does.

A passphrase that will create the database is asked for twice, as the desktop host and `loamnet` do. The
launcher's `db_encryption_locked` report carries `newDatabase` (no `loam.db` yet, or a start-fresh marker
waiting), and the locked screen shows a second field when that is true or when no passphrase has ever opened
this database (`passphraseNeedsConfirmation` in `src/lib/passphrase-confirm.ts`). An entry typed in
Encryption settings is always asked for twice. On an existing database one entry is enough: a typo just
fails to open it. Every passphrase field, on the locked screen and in Encryption settings, opts out of
Android autofill (`autoComplete="off"`, `importantForAutofill="no"`), so no autofill service is offered
the passphrase to save.

### Message notifications

The host phone's own person gets Android notifications for new messages while LOAM is in the background
(the foreground service keeps the process, and so the embedded server, alive). Joiners' browsers can't:
the Notification and Push APIs need a secure context and a node is plain HTTP, so the web client only plays
a tone and/or vibrates while its page is open (`apps/client/src/lib/alerts.ts`, Settings → Notifications).

- **Who the host is.** The host's WebView presents the launcher's per-boot host token to
  `POST /api/admin/claim` on every page load, even when it is already admin; the server keeps that
  session's user as `hostDeviceUserId` (in memory, cleared by the kill switch). The token counts only
  from loopback (the tunnel forwards the real caller's address), for this and for the admin claim. From any
  other address it is a wrong secret and counts against the claim's attempt limiter.
- **Which messages.** `broadcast()` hands each `messageCreated` to `notifyHostDevice` (realtime.ts), which
  passes `globalThis.__loamNotifyHost` (installed by main.js) a `HostMessageNotice` only for a message the
  host's own socket would receive (the same audience, shadow-ban and private-channel filter), never the
  host's own, a reaction, a bot's, or one from someone the host blocked. Text is cut to 280 characters. The
  notice carries the message's id; RN refuses one without it, since its notification could never be taken
  back.
- **When.** main.js posts it to RN as `loam-message-notice`; `src/lib/message-notifier.ts` shows it only
  while `AppState` isn't `active`, and only at the level the person chose in the web client's Settings
  (Direct messages, the default / Every message / Nothing), which the WebView posts as `loam-alerts` and
  RN keeps in SecureStore (`loam.alertLevel`). The in-page alert stays quiet in a hidden host WebView, so
  nothing plays twice.
- **How it looks.** `MessageNotifications.kt`: one notification per conversation (replaced by the next,
  with a count), on a "Messages" channel at high importance with Android's default sound and vibration,
  which the person changes in Android's settings for LOAM. The lock screen shows only "LOAM: New message"
  unless the person allows private content there. A tap opens LOAM at that conversation (the key rides the
  launch intent; `onOpenConversation` while running, `takeOpenedConversation` from cold), and the host
  screen moves the WebView there by setting its `location.hash` (`src/lib/webview-route.ts`). A tap from
  cold, before the WebView could route, waits until LOAM's own page has loaded
  (`pendingConversationAfterLoad`), since a route set on another page would write the conversation's id
  into that page's address. They are all
  cleared when LOAM comes to the front, at the start of every Emergency Reset (the kill switch calls
  `globalThis.__loamHostReset`, main.js posts `loam-host-reset`, whoever ran the reset and even with the host's
  WebView suspended), when the web client reports a reset (`loam-wipe`) and when LOAM closes after one.
  They are also cleared when the host screen first starts, before the runtime starts (the notifier's first
  `load`), and when LOAM is swiped away (`LoamHostService.onTaskRemoved`): a notification an earlier
  process showed can't be taken back, because the server's record of it died with that process. Each
  notification is marked local-only (`setLocalOnly(true)`), so Android doesn't bridge its text to a paired
  watch. The two Kotlin changes compile (`compileReleaseKotlin`) but have not run on a device (docs/21).
- **Taken back.** A notification never outlives the text it shows. The server remembers up to 256
  messages it handed over (in memory; the kill switch empties the record). When the record is full it
  forgets first a message that a newer one in the same conversation has replaced on screen; if every record
  is its conversation's newest, it forgets the oldest and takes that conversation's notification back.
  When one of the remembered messages is deleted
  (by its author or an admin, with its thread, with its channel, or by the retention reaper) or changed (an
  edit, a moderator's removal, an edit imported over sync), or its author is shadow-banned, it calls
  `globalThis.__loamWithdrawHostNotice({ messageId })`. When the host's person loses a channel (removed from
  or leaving a private one, or the channel deleted) it calls it with `{ conversation: "channel:<id>" }`.
  main.js posts either as `loam-message-withdrawn`; `withdraw` in `message-notifier.ts` removes that
  conversation's notification only if it still shows that message (an older message in the same
  conversation is on screen nowhere, so its withdrawal does nothing) and lowers the conversation's count by
  one, or removes the whole conversation's (`clearMessageNotification`, which cancels the same
  tag and id `show` used). Nothing more is shown in its place: the earlier message's text is not kept on the
  phone. A message whose notification is still showing is therefore never forgotten. **Outside the app's reach:** if the person turned on Android's notification history (Settings,
  Notifications), Android keeps its own copy of every notification it showed for 24 hours, and neither
  cancelling nor an Emergency Reset removes it.
- **Permission.** The `POST_NOTIFICATIONS` prompt the hosting notice already asks covers these; no other
  permission is involved, and nothing leaves the phone.

### Setup screens

The host app opens on its setup screens (`src/components/setup-wizard.tsx`) every launch, and the
embedded runtime only starts once they finish, so a new network's settings exist before the server first
reads its data folder.

- **First launch:** language (the app's own catalogs, `src/lib/i18n`; also the new node's `node.locale`),
  then the kind of network, its name, and Hotspot or Wi-Fi (the persisted host mode).
- **Later launches:** one screen. If the data folder holds a database that wasn't ephemeral, it offers
  **Continue** (one tap, nothing changes) or **Start a new network**, which takes a press-and-hold to
  erase the old one. If the last network was ephemeral (already unreadable), it offers to start a new one
  with the remembered answers, or to change them.

The three kinds (`src/lib/setup.ts`) are a named security profile (docs/09) plus the identity and
presence flags no profile covers, and a storage mode (docs/01):

| | Private and short-lived | Community | Choose every setting myself |
|---|---|---|---|
| `security.profile` | `hardened` (approval, 1 h messages, kill switch, `required`) | `standard` (open, kept, `optional`) | unchanged defaults |
| Names and photos | off | on | defaults |
| Presence | hidden | shown | default |
| DB encryption mode | `ephemeral` | `persistent` | unchanged |

After setup the host screen opens the share screen (the join codes), or the admin settings for the
third choice.

**Joining another network as a node.** The connection step's third choice, "Join another LOAM network",
makes this phone another node of a running network (docs/11 "Linking nodes"): connect to that network's
Wi-Fi in the phone's settings, then scan the **link code** its host shows (share screen → "Link another
LOAM node", `src/components/link-node.tsx`, which shows the hotspot's Wi-Fi code first) or its admin shows
in the web admin. `src/components/code-scanner.tsx` (expo-camera, QR only) accepts nothing else:
`src/lib/join-code.ts` recognises an ordinary join code ("that's for people; ask for the link code") and
a `WIFI:` code ("join that Wi-Fi first"), and refuses a link code without a key. There is no typed-address
fallback. The new node's config gets the scanned node as an enabled peer with its key pinned and the
code in `linkCode`; it hosts in Wi-Fi mode on the joined network, and its first sync round uses the code
to link both ways. The camera permission is only requested on this step; `RECORD_AUDIO` is blocked and the
camera hardware features are declared optional, so camera-less devices still install.

**How a new network starts.** `prepareNewNetwork` (`src/lib/new-network.ts`) sets the storage mode,
writes it into the launcher's mode hint (`.loam-db-mode-hint`, read back to verify), clears the stored
device keys (so anything of the old network left on flash stays unreadable, and a new passphrase network
gets a new key even from the same passphrase) and queues the starting configuration under a fresh
operation id. Both key items are read first (`snapshotStoredDbKeys`; no snapshot, no change), and the
clear goes last: if the hint or the clear fails (the clear may remove one item before failing on the
other), the keys, the mode and the hint are put back and verified, so a failed preparation leaves the
previous network openable. A rollback that doesn't fully land says so in the error. The hint matters on a fresh install: if the key handoff then fails (a
timeout, a Keystore error), the launcher sees an encrypted choice and locks instead of booting
unencrypted with no hint and no database. The operation rides every `loam-db-key-response` as
`newNetwork { id, config }` until the launcher acknowledges it (`loam-new-network-applied`), so a response
the launcher timed out on is simply resent. The app also stores the operation in SecureStore
(`loam.newNetwork`, `src/lib/pending-new-network.ts`) before it clears the previous network's keys, and
removes it on the acknowledgement: Android can kill the app before the launcher has started (the Node
runtime takes about ten seconds, up to a minute after an update), and without the stored copy the next
launch offered to continue the previous network and booted its old configuration under the new storage
mode. A launch loads the stored operation before it answers the launcher's first key request and sends it
again under the same id; while one is stored, the opening screen's Continue is for the new network, and
an Emergency Reset's close removes it with the setup record. The stored copy also says whether setup
finished clearing the previous network's keys (`keysCleared`: stored as not cleared, then the clear, then
stored again as cleared). A launch that finds it not cleared, because the app was killed in between, runs
the clear itself before any key is answered (`restorePendingNewNetwork`, `src/lib/db-encryption.ts`), so
the new network is never keyed by the previous network's device secret. A setup that fails after the clear
puts the previous keys back only once the stored copy reads as not cleared again; if it can't prove that,
it undoes nothing more and the next launch starts the new network. If the stored copy can't be read,
or that clear fails, no key is answered and the launcher locks with Retry; nothing is deleted. main.js applies it through `new-network.js`
`applyNewNetwork` before the boot decision reads the folder: durably write a `.loam-setup-pending` marker
naming the operation, empty the folder (keeping the marker and the mode hint, which already holds the
new network's mode), durably write `config.json`, then record the id in `.loam-setup-applied` and drop
the marker. The same id arriving again is a no-op, so a retry can never empty the network it already
created. If the folder can't be fully emptied or the configuration isn't durably written, the launcher
stays locked (Retry resends it) rather than booting under defaults, and while the marker names an
operation the folder doesn't record (`setupUnfinished`) every boot locks, even one whose key response
didn't bring the operation back: a half-erased folder must never read as a fresh install, which may
start unencrypted (review 2026-10-03 #2). Detecting a previous network errs towards keeping it: an unreadable database counts as
present and an unreadable ephemeral marker as absent. The remembered answers never keep a joining
node's link code (it is single-use), so "start a new one like last time" for a joining phone goes back to
the scan step.

### Native prebuild (SQLite drivers — plain + encrypted)
`fetch:native` (`apps/app/scripts/fetch-native-modules.mjs`) places **both** SQLite native modules
into the embedded project's `node_modules` (the DAL, `apps/server/src/db.ts`, lazy-`require`s whichever
one it needs, so both ship):

- **Plain `better-sqlite3`** (`@12.10.0`, the on-device default): the matching ABI-108 (Node 18)
  android-arm64 binary from `digidem/better-sqlite3-nodejs-mobile` (release `12.10.0`) is **VENDORED**
  at `apps/app/native-prebuilds/better-sqlite3/` and placed at `node_modules/better-sqlite3/build/Release/`.
  It used to be downloaded, but upstream re-generated that release's assets on 2026-08-17
  (non-reproducible build), so the pinned download stopped matching; the vendored file is the
  **original** binary earlier APKs shipped (see that directory's README). To move versions (e.g. back
  to `11.10.0`, the one CoMapeo ships), download and device-test the new asset, then replace the
  tarball and change the npm wrapper version and `PREBUILD_SHA256` together.
- **Encrypted `better-sqlite3-multiple-ciphers`** (`@12.11.1`, SQLCipher; used when
  `security.dbEncryption` is on and a key is handed across the bridge — docs/01): its android-arm64
  ABI-108 binary has no upstream release, so it's a **self-built prebuild VENDORED in the repo** at
  `apps/app/native-prebuilds/multiple-ciphers/` (tarball + reproducible build recipe + README, all
  committed). `fetch:native` extracts it into `node_modules/better-sqlite3-multiple-ciphers/build/Release/`.
  So the encrypted driver **now ships on-device** and `security.dbEncryption` modes take effect on a
  real device build (subject to on-device `PRAGMA key` runtime verification — docs/01). If it still
  won't load, the host screen locks (`db_encryption_driver_missing`: **Retry**, or a confirmed **Start
  without encryption**). The confirmation depends on the mode: in `ephemeral` the launcher has already
  deleted the old database, so it says so; in `persistent`/`passphrase` the encrypted file stays on disk
  and can be preserved (the actions live in `src/lib/driver-missing-recovery.ts`, with tests).

The JS side comes from the same place: the two wrappers and their runtime dependencies (`bindings`,
`file-uri-to-path`) are `npm pack` tarballs vendored at `apps/app/native-prebuilds/npm/`, unpacked
straight into `node_modules`, so `fetch:native` never contacts the npm registry and runs no install
script (see that directory's README).

The `.node` binaries themselves are **not committed** in `nodejs-assets/` (gitignored build output),
so re-run `fetch:native` after a clean checkout. `fetch-native-modules.mjs` sha256-verifies **each**
vendored tarball (native and npm) before unpacking it and stops on a mismatch. Each JS-wrapper version
and its `.node` source version must stay in lockstep (change both together).

### What's committed vs generated
- **Committed (source):** `apps/server/src/db.ts` (`driver` option), `embedded.ts`
  (`LOAM_DB_DRIVER`), `apps/app/scripts/{bundle-server.mjs,fetch-native-modules.mjs}`,
  `apps/app/nodejs-project-template/{main.js,package.json}` (the CJS launcher template),
  `apps/app/plugins/with-loam-host.js` (config plugin: cleartext to 127.0.0.1 only + arm64-only ABIs +
  hotspot/WiFi/FGS permissions + `data_extraction_rules.xml` + optional `uses-feature` + the
  stale-prebuild fingerprint), `apps/app/plugins/with-release-signing.js`, `apps/app/nodejs-assets/BUILD_NATIVE_MODULES.txt` (`0`),
  `apps/app/app.json` (package `com.loamnet.app`, `loam://` scheme, plugin), `apps/app/src/app/index.tsx` (host WebView
  screen + host menu + overlays), `apps/app/src/app/+native-intent.tsx` (incoming-URL policy), `apps/app/src/components/{host-panel,host-share-overlay,
  qr-code}.tsx`, `apps/app/src/hooks/use-hotspot.ts`, **`apps/app/modules/loam-hotspot/`** (the local
  Expo module: `expo-module.config.json`, `index.ts`, `src/*.ts`, `android/build.gradle` +
  `LoamHotspotModule.kt`, `LoamHostService.kt`), `package.json` deps, **`apps/app/native-prebuilds/multiple-ciphers/`** (the
  self-built encrypted-driver prebuild tarball + `build-mc-android-arm64.sh` + `CMakeLists.mc.txt` +
  `README.md` — vendored because no upstream Android/ABI-108 release exists) and
  **`apps/app/native-prebuilds/better-sqlite3/`** (the plain driver's original upstream binary,
  repackaged + README) and **`apps/app/native-prebuilds/npm/`** (the drivers' JS wrappers +
  `bindings` + `file-uri-to-path` as `npm pack` tarballs + README), all sha256-pinned in
  `fetch-native-modules.mjs`.
- **Generated at build time (gitignored):** `apps/app/android/` (prebuild — local modules are
  autolinked into it, not committed), `apps/app/nodejs-assets/nodejs-project/` (bundle output + web
  client + **both** SQLite native prebuilds, plain + encrypted), `android/loam-prebuild.sha256`, the
  APK/AAB.

### Manifest hardening (config plugin)
- **No backup or device transfer.** `allowBackup=false` + `fullBackupContent=false` cover API < 31, and
  `res/xml/data_extraction_rules.xml` excludes every domain from both `<cloud-backup>` and
  `<device-transfer>`. At targetSdk 31+ `allowBackup=false` alone does **not** stop Android 12+
  device-to-device transfer, which would otherwise copy `loam.db`, avatars, attachments and
  `config.json` to a new phone.
- **Optional hardware.** Wi-Fi, Wi-Fi Aware, location (+ GPS/network), Bluetooth/BLE, the camera and the
  touchscreen (`android.hardware.touchscreen` + `faketouch`, which every app otherwise implies as required)
  are declared `uses-feature required="false"`, so Play doesn't hide the listing from devices without
  them: tablets and Chromebooks without a radio, Android laptops with only a keyboard and trackpad. The app
  degrades (no hotspot, no mesh, no scanner). Both screen orientations (`android.hardware.screen.portrait` +
  `screen.landscape`) are declared optional too. `app.json` locks none (see "Large screens" below), but
  Google's code scanner, merged in through expo-camera, brings
  `com.google.mlkit.vision.codescanner.internal.GmsBarcodeScanningDelegateActivity` with
  `android:screenOrientation="portrait"`, and that alone makes the built APK imply a required portrait
  screen, which lets Play exclude landscape-only devices such as Android laptops. Check it in the merged
  manifest (`apps/app/android/app/build/intermediates/merged_manifests/release/`), not the generated
  source one.
- **Unused template permissions blocked** (`SYSTEM_ALERT_WINDOW`, `READ/WRITE_EXTERNAL_STORAGE`, via
  `android.blockedPermissions`), and `CHANGE_NETWORK_STATE` declared for the Wi-Fi Aware data path.
- **Deep links ignored.** `app.json` keeps the `loam://` scheme (Expo Router resolves its root URL
  through it and throws in a release build without one), which also exports a `loam://` VIEW intent
  filter. `src/app/+native-intent.tsx` rewrites every incoming URL to the host screen on launch and
  ignores it afterwards.
- **Themed icon.** `android.adaptiveIcon.monochromeImage` (a white wordmark on transparent).

### Large screens

The host runs on tablets, foldables and Android laptops (Google's Android-based laptops run Android apps
natively, with a keyboard, a trackpad, windowed apps and often no touchscreen) as well as phones. What is
declared: `app.json` `orientation: "default"` (no portrait lock; Expo writes
`android:screenOrientation="unspecified"`), `android:resizeableActivity="true"` on the main activity
(`plugins/with-loam-host.js`, `applyMainActivityAttributes`, tested) with Expo's `configChanges` kept so a
rotation or a resize never recreates the activity, and the touchscreen and both screen orientations as
optional (above; the code scanner's portrait-locked delegate activity would otherwise make portrait
required). Android 16
already ignores an orientation lock and a non-resizable flag on displays of 600dp and up for apps targeting
API 36, so this makes explicit what those devices do anyway and is what Play's large-screen checks read.
Every native screen is a scrolling column centred at `MaxContentWidth` (800dp), the boot/recovery screen
and the host menu's card included, so a short landscape window or a narrow split-screen pane scrolls
rather than clips; display mode puts its two codes side by side whenever that leaves them larger
(`displayCodeSize`), which covers landscape and a squarish laptop window. Every control is a `Pressable`
or `TextInput` with an accessibility role, so a mouse, a trackpad and a hardware keyboard reach it (Enter
submits the network-name, passphrase and model-URL fields); the hold-to-confirm controls work from
press-in to press-out, so a mouse press-and-hold fires them while a keyboard activation alone does not
(deliberate: the hold is the safeguard). The WebView shows the web client's desktop layout at laptop
widths (the client's own breakpoints) and handles keyboard and mouse itself. Whether a LocalOnlyHotspot
can start on a laptop depends on its Wi-Fi hardware and firmware, so there **Wi-Fi mode is the expected
path**: it hosts on the network the laptop is on, a wired one included (see "Hosting modes").

## Goal

An Android app that turns a phone into a LOAM host: it brings up a local WiFi hotspot, shows QR codes
so nearby people can (a) join the hotspot and (b) open LOAM once connected, and presents all other UI by
loading the **existing LOAM web client in a WebView**. iOS is secondary (hotspot control is far more
restricted there).

## What already exists

The Expo app now lives **in this repo at `apps/app`** (commit `107acf5` — the old sibling
`../react-native-test-app` description is obsolete, and the monorepo question below is settled by
action). It is a stock Expo Router starter on **Expo SDK 57 / React Native 0.86.0 / React 19.2.3**,
with the **new architecture (Fabric) enabled** (mandatory on this RN). There is **no LOAM-specific
code, no hotspot/native module, no embedded server, and no `react-native-webview` dependency yet**
(add it for the host WebView). It is a **managed** Expo app (`expo-router/entry`, no `android/`
checked in) — prebuild is required for nodejs-mobile.

## The pivotal decision: where does the server run?

The LOAM server is Fastify + `@fastify/websocket` (Node). For the phone to be the host, that server has
to run somewhere on the phone. Options:

1. **Embedded Node via `nodejs-mobile-react-native`** — run the *existing* `apps/server` unchanged inside
   the app. Most code reuse. Cost: requires leaving pure-managed Expo (use **Expo prebuild + a config
   plugin / custom dev client**; nodejs-mobile ships native code). Also constrains the SQLite driver
   (initiative 1): nodejs-mobile's bundled Node may lag `node:sqlite` — **verify `node:sqlite` (or your
   chosen driver) actually runs under nodejs-mobile before committing.** Native `better-sqlite3` is hard
   to cross-compile here.
2. **Port the server to the RN JS runtime** — not viable as-is; Fastify + a real WS server don't run in
   RN's JS context without significant rework.
3. **Phone as thin host UI only** — the RN app just shows QRs + WebView, and the actual LOAM server runs
   on a *different* device on the network. Contradicts "join the Android phone's hotspot and access
   LOAM," so probably not the intent — but worth confirming.

**Decision (settled): option 1 — the phone runs the server** via nodejs-mobile, and leaving pure-managed
Expo (prebuild) is accepted (see [decisions.md](decisions.md) #2).

### Spike verdict (2026-07-01): viable-as-is ✅

The de-risking spike **built and ran** `nodejs-mobile-react-native@18.20.4` under Expo SDK 57 /
RN 0.86 / new architecture (legacy-module interop layer) on an arm64 API-35 emulator — embedded Node
HTTP server answering requests. Findings that bind future work:

- **Use the maintained fork `@comapeo/nodejs-mobile-react-native@18.20.4-2`** — upstream works, but
  the fork adds the **16KB page-size alignment** Google Play requires (Nov 2025) which upstream's
  released binaries lack, and it is actively maintained (upstream is dormant since Oct 2024).
- **Embedded Node is 18.20.4 (ABI 108, EOL)** — the Node 22 upgrade upstream is stalled. Plan for
  Node 18 indefinitely (see "Runtime maintenance" below for what that costs). `node:sqlite` is absent on-device; the encrypted-driver verdict
  (better-sqlite3-multiple-ciphers) lives in [01](01-sqlite-migration.md).
- **ARM ABIs only** (`arm64-v8a`/`armeabi-v7a`): the x86 CMake build is broken upstream (#78/#88).
  Irrelevant in practice — devices and Apple-silicon emulators are arm64.
- **Ship native-module prebuilds; never rebuild npm modules on-device** — CoMapeo's
  `download-prebuilds` + patch-package pattern is the model.
- **`apps/server` is ESM; nodejs-mobile boots a CJS `main.js`** — a bundle step (esbuild/rollup →
  single CJS file) is needed, which also inlines the workspace packages (`@loam/schema` etc.).
- ~~Top remaining unknown: Fastify 5 on Node 18~~ — **closed by the phase-2 spike: works.** See below.
- **Production precedent:** `digidem/comapeo-mobile` (Expo 54, the @comapeo fork, better-sqlite3 +
  drizzle inside the embedded Node) is in production and actively developed.

### Runtime maintenance (Node 18 is end-of-life)

The Android host runs on `@comapeo/nodejs-mobile-react-native@18.20.4-2`, which embeds **Node 18.20.4**.
Node 18 reached end-of-life on 30 April 2025.

- **What runs on it:** only LOAM's own server bundle (`loam-server.js`) and the launcher (`main.js`). No
  third-party code is loaded at runtime beyond what the bundle and the vendored SQLite drivers contain.
- **What is exposed:** the server listens on `0.0.0.0` (`main.js` sets `HOST`), so its HTTP and WebSocket
  stack is reachable by anyone on the hotspot or Wi-Fi network the phone hosts or joins, and by any other
  network the phone is on that lets inbound connections reach it. Node's HTTP parser (llhttp), its core
  modules (`node:http`, `node:net`, `node:zlib`, `node:crypto`) and the bundled OpenSSL and V8 no longer
  get upstream security fixes on the 18 line. A future Node CVE in request parsing or a core module
  will not be patched here unless the fork rebuilds on a newer line. The fork's releases so far are
  packaging work (16 KB alignment, build fixes), not a commitment to backport Node security fixes.
- **What limits it:** the attacker must be on a network that reaches the phone (normally the local one);
  LOAM's own request handling (host allowlist, body caps, rate limits) runs after Node's parser, so it
  does not shield the parser itself.
- **The plan (owner's decision):** track the @comapeo fork for a build on a supported Node line (22 or later; Node 20 reached end of life
  in March 2026) and move to it when it
  ships; after any bump, re-verify the 16 KB page-size check ([docs/30](30-play-store.md) "Verified fine")
  and rebuild the vendored SQLite prebuilds for the new ABI (they are built for ABI 108). Tracked as
  **O13** in [docs/25](25-backlog.md) §0.

### Phase-2 spike verdict (2026-07-01): the real server runs on-device ✅

The actual `apps/server` (fastify 5 + @fastify/websocket; static files served by its own `static-files.ts`), esbuild-bundled to
a single CJS file, booted inside the @comapeo fork's Node 18.20.4 on an arm64 API-35 emulator and
passed a full protocol test via `adb forward`: `GET /api/config` (session cookie minted),
`POST /api/messages` → 201, static client + SPA fallback served, and a `messageCreated` WebSocket
broadcast received. **No fastify@4 pin needed.** Stretch goal also passed: the
`digidem/better-sqlite3-nodejs-mobile` ABI-108 android-arm64 prebuild loaded on-device and ran
CREATE/INSERT/SELECT — the encrypted-driver path (01) stands on proven ground.

Embedding recipe (validated; the bundle step should live in `apps/app`, e.g.
`scripts/bundle-server.mjs`, run before prebuild/EAS):
- esbuild: `bundle, platform node, target node18, format cjs`, entry the server, output
  `nodejs-assets/nodejs-project/loam-server.js` (~2.5 MB, zero native modules); alias `./db.js` to
  the platform driver implementation (the DAL seam); ship `apps/client/dist` inside
  `nodejs-assets/nodejs-project/` and point `LOAM_CLIENT_DIST` + `LOAM_DATA_DIR` at app-writable
  paths from the CJS launcher (`main.js`), which `require`s the bundle.
- After the upstream fixes landed with 03 part A + this spike (exported `buildApp()`, no bare
  `crypto.randomUUID()`, `LOAM_CLIENT_DIST` env), the embedded entry can call `buildApp()` directly
  — no top-level-await wrap, no `import.meta.url` shim.
- Android specifics: `app.json` needs `android.package`; `nodejs-assets/BUILD_NATIVE_MODULES.txt`
  containing `0` is **mandatory** once native-module prebuilds ship (else gradle tries host
  rebuilds); build with `expo prebuild` + `gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a`.
- Cold start on the emulator was ~80 s (asset copy + first `require`), ~10 s after; plan a
  "starting host…" UI state. Verify with `adb forward` + host-side undici WebSocket
  (`new WebSocket(url, { headers: { cookie } })`).
- Build-env notes: needs a real JDK (Android Studio's JBR 17 — a bare JRE fails with "No Java
  compiler found"); pnpm blocks the package's postinstall (scaffold `nodejs-assets/` manually); the
  module is CJS with no `.default` export; an Expo 53/Gradle strict-validation failure (#95) exists
  that the fork fixes — watch for it in EAS builds.

## Hotspot

Modern Android blocks silent programmatic tethering, but **`WifiManager.LocalOnlyHotspot`** is a strong
fit for LOAM: an app can start a **local-only** hotspot (no internet sharing — exactly LOAM's off-grid
model) and receives the generated **SSID + password** in a callback, which you render as the join QR. No
system-settings trip, no root. Caveats: needs location permission, one local hotspot at a time, and a
**native module** (no managed-Expo API) — reinforcing the prebuild/bare direction above. iOS has no
equivalent public API (Personal Hotspot is user-driven), so iOS hosting is out of scope for v1.

**Implemented (`feat/android-hotspot-join`):** `apps/app/modules/loam-hotspot` is a local **Expo
Module** (Kotlin, `LoamHotspotModule.kt`) exposing `startHotspot(): Promise<{ssid,password}>` and
`stopHotspot(): void`. `startHotspot` calls `WifiManager.startLocalOnlyHotspot(callback, handler)` and,
on `onStarted`, resolves with the reservation's credentials — `SoftApConfiguration.getSsid()`/
`getPassphrase()` on API 30+, falling back to `WifiConfiguration.SSID`/`preSharedKey` on older. It holds
the single reservation, resolves each promise exactly once, and rejects with an `ERR_HOTSPOT_*` code
(busy, unavailable, no credentials, no channel, incompatible mode, tethering disallowed, permission,
failed; `src/lib/hotspot-errors.ts` maps each to the host catalog, and the English message is for logcat
only) on `onFailed`, a `SecurityException` (missing permission), or any other failure — so the
emulator's no-WiFi failure surfaces cleanly instead of hanging. The JS wrapper
(`modules/loam-hotspot/index.ts`) loads the module with `requireOptionalNativeModule`, so importing it
off-Android yields `null` rather than a crash. `src/hooks/use-hotspot.ts` requests the runtime
permissions via one `PermissionsAndroid.requestMultiple` call **before** starting, tracks a module-scope
singleton state (Android allows one hotspot per process), and never throws: denial/failure lands in an
`error` phase. The request list and the grant rule are the pure, unit-tested
`src/lib/hotspot-permissions.ts`:

- **API 33+:** only `NEARBY_WIFI_DEVICES` is requested (Android's "Nearby devices" dialog), and its grant
  decides. It gates `startLocalOnlyHotspot` there, and the manifest marks it `neverForLocation`, so there
  is no location dialog and no "Approximate" choice.
- **API 31-32:** `ACCESS_FINE_LOCATION` and `ACCESS_COARSE_LOCATION` are requested together. Android 12
  requires a fine request to carry coarse in the same dialog, and on some Android 12 releases a fine-only
  request is ignored outright (no dialog, a logcat "ACCESS_FINE_LOCATION must be requested with
  ACCESS_COARSE_LOCATION"). The start needs **fine** location: a user who picks "Approximate" has denied
  the hotspot and sees the location message.
- **Below 31:** the same fine + coarse request (one permission group there) and the same fine rule.

The share screen's explanation and the "permission denied" message follow the same split, so neither
names the wrong dialog. The config plugin (`with-loam-host.js`) declares coarse beside fine and caps
**both** with `android:maxSdkVersion="32"`, so an API 33+ install never holds location at all. The two
sides must move together: a runtime request for a permission the manifest doesn't declare at the running
API level auto-denies with no dialog. (An earlier build capped fine location while the JS side still asked
for it on API 33+, and the hotspot could not start on any API 33+ device, a "Host stopped / location
permission is needed" regression found on a Galaxy S25 Ultra.) `src/__tests__/with-loam-host.test.ts`
checks that every permission the runtime request asks for on each API level is declared and not capped
below that level. The mesh radios fit inside the cap: they ask for fine location only on API 29-32
(Wi-Fi Aware) and below 31 (BLE scanning). Checked on the API 35 emulator only (the merged manifest
carries the cap; the hotspot asks for Nearby devices alone); not yet verified on a physical API 33+ phone
or an Android 12 phone.

**Host UI:** `src/app/index.tsx` renders a compact host bar above the LOAM WebView with a **"Share ·
Host"** button (a top bar, not a floating overlay — an Android WebView swallows touches on any native
view layered over it, so an on-top button wouldn't register). It opens `HostShareOverlay` (a
full-screen modal). The overlay starts the hotspot on open and feeds
`{ssid,password}` + the derived Step-2 display (`src/lib/join-display.ts`) into the presentational
`HostPanel`, which shows **Step 1** (WiFi-join QR + SSID/password text) and **Step 2** (LOAM-URL QR +
address text). While the hotspot runs, the join URL is the hotspot's **own discovered address** (see "The
Step-2 address" above — Android assigns it at random, so there is nothing to show until it is
found; Step 2 says "Finding the hotspot's address…" meanwhile, and gives the manual Gateway route if it
never is). When the hotspot can't start, `HostPanel` shows the error in Step 1 while keeping Step 2 with
the launcher-reported LAN address (graceful degradation).

**Display mode** (one button on the share screen; it replaced the earlier separate "Keep screen on" and
"Kiosk mode" switches in 0.6.0): shows the join codes full screen, as large as the screen allows with no
scrolling (one code in Wi-Fi mode; two on a hotspot, side by side whenever that leaves them larger:
landscape, or a squarish window), holds an
`expo-keep-awake` lock so the screen stays on, and pins LOAM in front with Android **screen pinning**
(`Activity.startLockTask()`, exposed from `LoamHotspotModule` as `startKiosk`/`stopKiosk`). Leaving it
takes a press-and-hold; without device-owner provisioning Android also offers its own exit gesture
(**swipe up and hold** on gesture nav, or hold **Back + Recents** on 3-button nav), which asks for the
phone's screen-lock PIN when one is set, so a host left out in public should set a device PIN first. The
network keeps running with the screen off either way; the screen only stays on so the codes can be seen.
Both native calls are best-effort no-ops when unsupported and never throw; the pin is released on
unmount. Still open: the in-app press-and-hold calls `stopLockTask()`, and whether the phone then asks for
its screen lock depends on Android's own "ask before unpinning" setting; nothing asks when pinning was never
granted. An in-app device-credential check before leaving is not built; it needs a decision and a device. The overlay also shows the app **version** (`Constants.expoConfig?.version`).

## QR codes (mostly already solved)

`packages/qr` already has what's needed:
- **`wifiPayload(ssid, password, auth)`** → the standard cross-platform `WIFI:T:WPA;S:…;P:…;;` string
  that Android/iOS cameras understand for one-tap joining. Feed it the LocalOnlyHotspot SSID/password.
- **`encodeQR()` + `renderQRToSvg()`** → the LOAM access URL QR (the phone's hotspot IP + client port).
  The server already computes its LAN address in `localIPv4()`.

So the RN app can render QRs by sharing `@loam/qr` (if the app joins the monorepo) or by having the
embedded server produce the SVGs.

**Settled QR scheme** (decision #6): a **two-step flow** —
1. **WiFi-join QR** from `wifiPayload(ssid, password)` (LocalOnlyHotspot credentials). Scanning it with
   the OS camera connects the device to the hotspot in one tap.
2. **LOAM-URL QR** from `encodeQR(http://<hotspot-ip>:<clientPort>)`. Once connected, scanning it (or
   tapping through) opens the client.

Suggested refinements (owner is open to better ideas): show them **sequentially** ("Step 1: connect →
Step 2: open LOAM") rather than side by side, since a camera can't act on both at once; and offer a
**manual fallback** (plain SSID + password text, and the URL) for cameras that don't parse `WIFI:`
strings. The standard `WIFI:` payload is the most cross-platform option (both Android and iOS cameras
support it); avoid Android-only Easy Connect for v1.

## WebView integration

- The embedded server serves the built client from `apps/client/dist` with an SPA fallback (already
  implemented in `registerStaticFiles()` / `setNotFoundHandler`). The host phone's WebView loads
  `http://127.0.0.1:<clientPort>` (`HOST_WEBVIEW_ORIGIN` in `src/lib/join-url.ts`); remote joiners load
  `http://<hotspot-ip>:<clientPort>`. **Never `localhost`:** the embedded server binds the IPv4 wildcard
  only, so nothing of LOAM's listens on `[::1]`, and any other app with the INTERNET permission can bind
  `[::1]:3000` without a conflict. Chromium tries `::1` first for `localhost`, so that app's page would sit
  at LOAM's pinned origin and receive the injected host token and transport key. The WebView `source`,
  the `isLoamUrl` pin (which `navigationDecision` uses) and the bootstrap fetch all use the IP literal, and the network
  security config permits cleartext to `127.0.0.1` only, so a stray `localhost` load fails instead of
  reaching another app. (Builds before this change loaded `localhost`. WebView storage is per origin, so on
  a network that keeps its data the host's own person starts as a new member after the update; the host
  token makes them admin again. At launch the host requests native cleanup of `localhost` without loading
  a page there. On WebViews with scoped browsing-data deletion this covers IndexedDB, localStorage and
  the HTTP cache. On older Chromium WebViews, and wherever the site call throws, the origin-level fallback
  (`deleteOrigin`, in `deleteWebOriginData`) targets the IndexedDB message cache;
  the old localStorage token can remain, but the host no longer loads or reads that origin.)
- WebView needs: `localStorage`, IndexedDB (not used on a network with an encrypted database, where the app
  keeps no local copy; `localStorage` stays on, see "No persistent copy" below), and WebSocket allowed. The host network always requires encryption, so the WebView holds no cookie identity: it
  is handed the node's transport key and the host token (`window.__loamHostTransportKey`,
  `window.__loamHostDeviceToken`, `src/lib/host-injection.ts`), resumes a bound session with a sealed
  `POST /api/session/resume`, and keeps its identity token in `localStorage`. The WebSocket (`ws://` to 127.0.0.1) works in a WebView, and cleartext HTTP is permitted to
  `127.0.0.1` only (network-security-config; the embedded server has no TLS).
- The client already supports a configurable server origin (`loam.serverUrl` in localStorage) and uses
  `credentials: "include"` — but same-origin (WebView → 127.0.0.1) is simplest; prefer that.
- **Emergency reset from the host app** (in the host menu on every network, set apart at the bottom
  (`src/components/host-menu.tsx`), and at the bottom of Encryption settings) closes the app once everything is erased: the native
  `closeApp()` (loam-hotspot module) stops the host service, finishes the task and kills the process. A
  nodejs-mobile runtime can't be started twice in one process, and reattaching to the wiped server left the
  launcher stuck ("Couldn't finish starting LOAM"), so the next launch is a fresh process that opens on the
  setup screens. Before it closes, `closeLoamAfterReset` (`src/lib/reset-close.ts`, used by both reset
  paths) empties the share-sheet cache, deletes the setup record (`loam.setup`) and deletes every cookie and
  all of the WebView's storage (localStorage, IndexedDB, caches) natively (`deleteAllWebData`). The WebView
  only ever shows LOAM, so nothing else is lost, and no per-site call is needed whose handling of an
  IP-literal origin is uncertain. It waits at most 1.5 s for that delete, and a step that fails never
  keeps the app open. So setup never names or pre-fills the erased network, and doesn't highlight the last
  choice. Only then,
  though (`resetOutcome`, `src/lib/emergency-reset.ts`): an erase the server couldn't verify complete
  (`complete: false`, the node stays 503-locked) stays on screen saying so, with a Close button. What it
  says follows the kill switch's `journaled` (forwarded by main.js through `reset-reply.js`; an answer
  without it counts as journaled): with the wipe journal on disk, reopening LOAM finishes the erase; without
  it a restart doesn't, so the screen says the reset couldn't be recorded and didn't finish, and asks for
  it to be run again after reopening. On a fixed-key node the screen waits for the device-key clear the
  server handed off (`keyClearRequested`), which `attemptWipeKeyClear` closes the app after, or shows the
  failure of with a retry.
- **Two kinds of device-key clear** (`finishWipeKeyClear`, `src/lib/emergency-reset.ts`). main.js asks with
  `loam-wipe-restart`: with no payload when a running server was just reset (a **live** clear), and with
  `{ resume: true }` when it finds, at its own boot, a wipe journal still at `key-clear-ready` (a reset an
  earlier launch never finished). A live clear deletes the setup record first, so it is gone even if a later
  step dies, then clears the key and acknowledges `loam-wipe-complete`, then closes LOAM. A resumed clear
  runs in a launch whose setup screens have already run, so the setup record names the new network: it
  deletes the last shared file and the WebView's data, clears the key and acknowledges, and neither deletes
  the setup record nor closes, so the boot carries on with the setup just made. A failed clear shows Retry,
  with no acknowledgement and no close. While a clear is under way or has failed, the 1.5 s re-bootstrap that
  the web client's `loam-wipe` message schedules does not run (`mayRebootstrapAfterWipe`): it would only
  remount the WebView against a server that is gone.
- **The host token and key reach the WebView only by injection** (`injectedJavaScriptBeforeContentLoaded`),
  never in the start URL: the client trusts those globals over a pin, and a URL is something anyone can
  craft (review 2026-10-03 #1). The injected script runs at the start of every page, so it sets
  `__loamHostDeviceToken`, `__loamHostTransportKey` and `__loamHostNoLocalCache` only when
  `location.origin` is `http://127.0.0.1:3000` (`src/lib/host-injection.ts`). The navigation guard can't
  be relied on alone: react-native-webview's `onShouldStartLoadWithRequest` lets a load through when the
  JS thread doesn't answer within 250 ms, as while a model file is being verified. So a WebView message
  from any other origin is ignored, and a foreign page the WebView reports is stopped and LOAM is loaded
  again (the WebView is remounted).
- **Every navigation is decided by `navigationDecision(url)`** (`src/lib/host-injection.ts`). The WebView's
  `originWhitelist` is `['*']` on purpose: under a narrower list react-native-webview hands a URL that fails
  it straight to Android (`Linking.openURL`, so an intent) and never asks `onShouldStartLoadWithRequest`, so
  the app's own filter never ran for outside addresses. Now the handler answers every navigation: `load` for
  LOAM's origin, `external` (the system browser) for any other `http(s)` address, and `block` for every other
  scheme (`intent:`, `tel:`, `market:`, `file:`, `javascript:`, `data:`, `blob:`, `about:blank`, and an empty
  or unparseable URL). The scheme is read from the text and lower-cased there, because React Native's `URL`
  is a few regular expressions that neither validate nor lower-case, and it is checked before the origin: a
  `blob:` URL made by LOAM's page reports LOAM's origin, yet is no page to load. The route script
  (`webViewRouteScript`) sets `location.hash` only when `location.origin` is LOAM's, for the same reason as
  the injection: a slow JS thread can let another page hold the WebView briefly.
- **After an Emergency Reset** the node rotates its transport key. The host screen re-fetches
  `/api/bootstrap` for the new `#k=` and remounts the WebView when the client reports the `wipe` event
  (which also clears its old pin). The WebView is also handed the node's key directly: alongside the
  per-boot host token (`window.__loamHostDeviceToken`), `injectedJavaScriptBeforeContentLoaded` sets
  `window.__loamHostTransportKey` to the key from the loopback `/api/bootstrap`, and the client adopts it
  over any stale or broken pin without asking. That covers a WebView that **missed** the wipe event, and
  a node with an ephemeral DB key, which mints a new transport key on **every boot** — without it the host's
  own screen would hit the rescan gate and a "different key" prompt on each launch. The injection only
  happens in the host's own WebView, pinned to the loopback origin (`navigationDecision` in
  `onShouldStartLoadWithRequest`, and the origin check in the script itself, above), so a LAN browser never
  gets it; LAN joiners of an ephemeral-key node
  rescan the QR after each host restart (docs/08). The client also purges its cached data when its
  server-confirmed identity changes, so a missed wipe doesn't leave old messages on screen.
- **No persistent copy of messages outside the encrypted database.** On every encrypted network (any DB mode but `off`,
  read from the persisted choice when the launcher reports `ready`; the WebView waits for it) the injection
  also sets `window.__loamHostNoLocalCache`, as the desktop host's preload does (docs/24 "Storage
  partition"). The web client (`lib/local-store.ts`) then keeps no IndexedDB: what the host's own screen
  shows is held in memory and loaded from the node on loopback at each page load, and a `loam-poc` database
  an older version of the app wrote is deleted on the first page load under the flag. The WebView also gets
  `cacheEnabled={false}`, so pictures served in the clear (`optional` transport mode) aren't kept in an HTTP
  cache, and each WebView mount on such a network calls `clearCache(true)` to drop one an older version
  wrote. localStorage stays on (the identity token and preferences, no message text, though
  `loam.lastConversation` names the last conversation, such as `/dm/user.<id>`), and so do the cookie, the
  service worker registration and its Cache Storage (build files only). When LOAM closes after a reset it
  deletes all of the WebView's cookies and storage natively first (`deleteAllWebData`, above), and a resumed
  device-key clear does the same before the new network's page loads, so the purge doesn't depend on
  the page receiving the `wipe` frame. That covers a reset run from the host app and every fixed-key
  reset, which closes LOAM after the device-key clear wherever it was started. An in-process reset started
  elsewhere (the web admin page, the panic token) leaves the app running, and the WebView's purge still
  relies on the `wipe` frame. An `off` network keeps both caches, as before. Not yet checked on a device.
- **Routes live in the fragment.** The web client's routes are fragment routes (`/#/dm/<id>`), so a reload
  asks the node for `/` alone. The host screen moves its WebView to a conversation, the rules or the admin
  page by setting `location.hash` (`src/lib/webview-route.ts`, `webViewRouteScript`, only on LOAM's own
  page), and the client follows `hashchange`. The assistant settings open at `/#/admin?section=llm`.

### What the host phone logs

nodejs-mobile copies the embedded server's stdout and stderr to logcat, and logcat sits outside the encrypted
database: `adb logcat`, a bug report or some backup tools can read it after the fact. So the Android entry
(`embedded-main.ts`, `startAndroidServer`) starts the server with `requestLogging: false`: no line per request,
because each one carries the joiner's address, port and a timestamp, an activity record for the whole network.
LOAM's own warnings and errors still go to logcat (Fastify's per-request error lines are muted with the request log), and they carry no message text, names or keys (the request serializer
drops query strings, the tunnel hides paths, and the assistant's error lines are scrubbed of key-shaped text).
A request line that is logged (an error, or `loamnet --verbose`) names the matched route pattern
(`/api/dms/:userId`), `[page]` for anything the client build serves, `[unmatched]` or `[tunnelled]`, never
the concrete path. At error level an assistant backend failure logs only the provider and HTTP status;
the backend's own text, cut to 200 characters, is logged at debug only.
The React Native side logs no URLs either (`onHttpError` logs the status only, since the page URL names a
conversation).

Known gap: the on-device assistant library, llama.rn 0.12.6 (prebuilt), writes each prompt's token ids to
the system log at info level (tag `RNLlama`, `prompt_tokens = …`). Token ids decode to text with the
model's public vocabulary, so a prompt sent to the on-device model, the member's question and the chat
history it carries, can be read back from logcat. This stays true until the library is built from source
with that line removed (docs/06). The desktop app keeps its log in memory (docs/24) and the `loamnet` terminal app logs a line per
request only with `--verbose`.

## Monorepo question — settled

The RN app lives in this repo at **`apps/app`**, sharing `@loam/qr` and `@loam/schema` directly (one
source of truth for the wire contract and QR helpers) and CI. The accepted tradeoff is a heavier
workspace install (Expo/RN toolchain); gating its install remains an open nicety. See
[decisions.md](decisions.md) #4.

## Suggested next spikes (de-risk before building UI)
1. ~~nodejs-mobile viability~~ — **done, passed** (phase 1).
2. ~~Real server on-device (Fastify 5 / bundling / static / WS)~~ — **done, passed** (phase 2).
3. **Encrypted driver prebuilds** — **build DONE, on-device verify pending.** The
   `better-sqlite3-multiple-ciphers` ABI-108 android-arm64 prebuild has been cross-compiled (fork of
   `digidem/better-sqlite3-nodejs-mobile`'s recipe with the MultipleCiphers amalgamation swapped in),
   vendored at `apps/app/native-prebuilds/multiple-ciphers/`, and wired into `fetch:native` so both
   drivers ship — the APK carries the exact vendored binary with the right symbols (build evidence,
   `readelf`-verified). What's left is a **release gate**: the MC JS wrapper's declared `engines` are
   Node 20.x/22.x (not the embedded Node 18), so ABI-108 load alone isn't proof — load the wrapper +
   open/key + reopen (correct **and** wrong key) + `PRAGMA rekey` must be exercised **on physical
   hardware** under the embedded Node 18.20.4 (see [01](01-sqlite-migration.md)). The plain-prebuild
   half is already proven on-device (phase 2 stretch goal).
4. ~~`LocalOnlyHotspot` native module returning SSID/password~~ — **done** (`apps/app/modules/loam-hotspot`);
   emulator-verified end to end (the API-35 emulator's virtual WiFi returned a real SSID/passphrase).
   Physical-device SoftAP behaviour may differ; the two-phone join below passed on a Galaxy S25 Ultra on
   2026-09-28 (docs/25 §9, HW1). A Pixel is still untested.
5. ~~WebView loading the served client over the hotspot, with cookies + WebSocket working end to end~~ —
   **done on a physical device** (2026-09-28, the same two-phone run: a second phone joined the hotspot and
   opened the Step-2 URL).

Only after those pass is the QR/host UI mostly glue over `packages/qr`.

### Physical-device test (owner)
The emulator can't create a real hotspot (no WiFi radio), so the end-to-end join is a two-phone test:
1. Install + launch the APK; wait for LOAM to load, open the host menu, tap **Invite people**, and grant the permission
   prompt(s): location always (choose **Precise** below Android 13, where the hotspot needs it), plus a
   nearby-WiFi-devices prompt on Android 13+ (API 33+), which is the one that counts there.
2. Confirm **Step 1** shows a real SSID + password. On a second phone, scan the Step-1 WiFi QR (or type
   the creds) to join the hotspot.
3. Wait for Step 2 to show a QR (it reads "Finding the hotspot's address…" for a few seconds), then
   scan it → LOAM opens over the hotspot. If Step 2 instead says the address couldn't be worked out, note
   the "this host's addresses" line and the joining phone's Wi-Fi **Gateway** — that's the bug report.
4. Post a message from the second phone; confirm it appears on the host (proves the WS/LAN path).

## Open questions
- ~~Server hosting model~~ — settled: embedded Node (spike-verified twice, incl. the real server).
- ~~Co-locate the RN app in this monorepo?~~ — settled by action: `apps/app`.
- ~~The "two hotspot QR codes"~~ — settled: WiFi-join QR + LOAM-URL QR, shown sequentially.
- ~~Fastify 5 vs pin fastify@4~~ — settled: Fastify 5 works on the embedded Node 18.
- iOS in scope at all for v1? (Recommend no.)
