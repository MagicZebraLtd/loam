# 12. Operator's guide: running a LOAM network

> **Audience: the host,** the person who runs LOAM so everyone nearby can talk. This walks through
> choosing a device, starting a network, letting people in, shaping and moderating it, linking it to
> other networks, and erasing it in a hurry. The deeper docs are linked as you go: [02](02-kill-switch.md)
> Emergency reset, [04](04-android-host-app.md) the Android app, [08](08-transport-security.md) transport
> encryption, [09](09-security-profiles.md) security profiles, [11](11-node-sync.md) linking networks.

LOAM has no accounts. The host device runs the whole network; nothing it holds leaves the local
network unless you link it to another LOAM network.

## 1. Choosing a host

| Host | How | Good for |
|---|---|---|
| **Android phone** | the LOAM app ([latest release](https://github.com/MagicZebraLtd/loam/releases/latest)) | Anywhere: the phone makes its own Wi-Fi, so no router or internet is needed. |
| **Mac, Linux or Windows computer** | the desktop app ([loamnet.com/desktop](https://loamnet.com/desktop)), or `npx loamnet` | A laptop already on a Wi-Fi network, or one sharing its own hotspot. |
| **Raspberry Pi** (or any always-on box) | `npx loamnet` | A fixed spot that stays up; a good partner for a phone network to link with. |

iPhones can join any network but can't host one: iOS doesn't let an app start a hotspot, and pauses apps
in the background. A Mac can host with `npx loamnet`.

**How many people.** A phone hotspot admits a limited number of devices, set by the phone, and LOAM can't
read or raise that limit. Nobody has measured a client count or a range yet. For a larger group, host from
a laptop or Raspberry Pi on a router (or put the phone in Wi-Fi mode on that router).

**Set the clock.** Message lifetimes, timeouts, linking and mesh mail all go by the host's clock. A
Raspberry Pi has no battery-backed clock, so off-grid it starts from roughly the time it last shut down.
Set the date before an event (`sudo date -s "2026-11-07 09:00"`) or fit a clock module, and expect the
clock to jump when the Pi next reaches the internet. LOAM doesn't check its own clock at start-up.

## 2. Starting a network

### On an Android phone

Install the APK and open LOAM. Setup asks four things:

1. **Language.** For the app and for the network: everyone who joins sees LOAM in it. An admin can
   change it later in the admin area.
2. **Kind of network:**
   - **Community:** anyone nearby can join, people choose a name and photo, messages are kept, and the
     database is encrypted with a key held in the phone's keystore, so it survives a restart.
   - **Private and short-lived:** random names and pictures, messages gone after an hour by default (a
     channel can be set to keep them longer), each person approved before they can join, encrypted
     connections only, and nobody can see who's online. The database key exists only while LOAM runs:
     once LOAM closes or the phone restarts, the network is gone for good (pictures and files are
     deleted the next time LOAM starts).
   - **Choose every setting myself:** standard settings, opening the admin area so you can set
     everything. Stored encrypted unless you turn that off.
3. **Name.** What people see when they join (blank means "LOAM").
4. **How people connect:**
   - **Hotspot:** the phone makes its own Wi-Fi. Works with no router and no internet. Android asks for
     the Nearby devices permission to start it (location on Android 12 and older; LOAM never reads
     your location).
   - **Wi-Fi:** everyone on the Wi-Fi the phone is already on. No hotspot, no extra permission. Guest,
     hotel and campus Wi-Fi often stop devices reaching each other; if nobody can connect, use Hotspot.
   - **Join another LOAM network:** this phone becomes a second node of a network that's already
     running (see [§6](#6-linking-networks)).

The host phone is the network's admin automatically: the app hands its own screen a one-off token that
nobody on the network can see. The next time you open LOAM it offers **Continue** with the same network,
or **Start a new network**, which erases the old one (press and hold to confirm). A Private network that
has ended just shows setup again.

**The host menu** (top right) has **Invite people** (the join codes), **Encryption**, **AI assistant**,
**Network rules**, **Privacy policy**, **About LOAM** (version, website, email) and, last and in red,
**Emergency reset**.

### Running LOAM from a desktop app

If you would rather double-click than open a terminal, download the desktop app for your Mac, Windows PC or
Linux laptop from [loamnet.com/desktop](https://loamnet.com/desktop). It asks for a name, the kind of network
and how to keep its data (in the computer's keychain, behind a passphrase, or only while it runs), then shows
the code to scan, and you are the admin. Closing its window keeps the network running; **Quit** stops it.
Say yes to the firewall question the first time, or phones cannot reach it, and put the computer and the
phones on the same network (for no router at all, turn on the computer's own hotspot first; the page says
how). The desktop app ships with LOAM 0.7.0. The Mac app is signed and notarized by Apple; the Windows
installer isn't signed yet, so Windows asks you to confirm it once. The Windows, Linux and Intel Mac builds
have so far only been checked automatically, not run on real machines. [docs/24](24-electron-desktop.md) has
the details, including how Emergency Reset works with each way of keeping the data.

### On a computer or Raspberry Pi

```bash
npx loamnet                 # or: npm install -g loamnet && loam
```

In a terminal it opens a full-screen view that keeps the join QR on screen, with **Activity**, **People**,
**Settings** and **Debug** screens a number key away (`?` lists the keys). **Press `o` to become admin:**
your browser opens LOAM already signed in as admin, through a link that works once, until the dialog closes; press
`p` in that dialog for a QR that makes a phone admin instead (it stops working when the dialog closes too).
The link is on `http://127.0.0.1`, never `localhost`, which can resolve to the IPv6 address `[::1]`, where
another account on the computer could be listening. It uses the port LOAM listens on, even when
`CLIENT_PORT` advertises another to joiners (a proxy in front, say), and if you set `HOST` to one address,
that address. With `HOST=localhost` the link uses `127.0.0.1`, but Node may bind `[::1]` for that name, and
then the link misses LOAM (not fixed yet). The link also stops working after 10 minutes. Nobody becomes admin by opening a new network
first. Your admin identity lives in that browser, so keep using it. **People → m** makes anyone who has
joined an admin too.

**Kiosk mode** (`k`, or start with `--kiosk`) leaves only the join QR, the network's name and the number
of connected devices on screen until a password is entered, for a computer left out for people to join
from. On an approval network its QR lets people straight in. It locks the screen, not the computer, so on a
machine left alone run `exec loam --kiosk` under its own user account. Without a terminal (a service) or
with `--plain`, `loam` prints the address and the QR instead; while nobody is admin, a one-time admin link
is printed (in a terminal) or written to `admin-link.txt` in the data folder (for a service), never to the
log. Useful options (`loam --help` has them all):

| Option | Effect |
|---|---|
| `--port <n>` | Listen on another port (default 3000, or the next free one). |
| `--data-dir <dir>` | Where the data lives (default `$XDG_DATA_HOME/loam` or `~/.loam`). |
| `--encrypt` | Encrypt the database (pictures and files are stored beside it, unencrypted). The passphrase comes from `$LOAM_DB_KEY` or a prompt; `--encrypt ephemeral` uses a key that lives only in memory. |
| `--kiosk` | Start locked in kiosk mode. |
| `--plain` | Print the QR and addresses instead of the full-screen view. `--verbose` adds a line per request, naming the route (`/api/dms/:userId`), never the conversation. |

The terminal's **Settings** screen changes the main network settings live (the same ones as the web
admin's) and remembers the port, a pinned join address and kiosk mode for the next start, in `cli.json` in
the data folder.

**One node per data folder.** A second `loam` on a folder that is already in use is refused, with a message
naming the folder. (Its port search would otherwise step past the first node's port and start a second
node on the same database, each with its own copy in memory: a reset on one would leave the other serving
everything.) To run a second, separate network on the same computer, give it another `--data-dir`.

**`config.json` and saved settings.** A `config.json` in the data folder sets the starting configuration.
Once anyone saves a setting from the admin page or the terminal's Settings screen, the saved settings win
over the file for every key, and a setting cleared there (the retention time, the panic token, the sync
token, the admin passphrase, the chat service's key, the system prompt) stays cleared although the file
still gives it. The node logs a warning at start-up naming any such key. From then on, change settings
where you saved them. One block is the other way round: `llm.onDevice`, the Android host's own model
settings. When `config.json` carries it the file wins, because the app writes its model choice there, and
an admin's change to it is written into the file. A node nobody has saved a setting on keeps reading the file, also after an Emergency
Reset on an unencrypted node. A reset on a node encrypted with a passphrase (`--encrypt`) stores the
settings it had as saved settings, so from then on those win over the file too.

**A network that keeps nothing between starts** (a "Private and short-lived" network in the apps, `loam
--encrypt` with an empty passphrase) has a new database at every start, and saved settings are stored in
the database. Up to and including 0.8.0 that meant every setting saved from the admin page or the Settings screen came
back as the file's value, or the default, at the next start, with nothing to say so: joining open again,
the Emergency Reset off and its panic link dead, the retention time gone. On such a network each save is
now also written into `config.json` (the whole configuration, replacing the file), so the next start runs
what was saved. Two things are not written there, because the file is not encrypted: a sync token and a
chat service key that were entered in the admin page. Sync and that service are written as off, and need
setting up again after a restart; a token or key that `config.json` already held is kept. If the file can't
be written the save still applies until the node stops, and the log says so. The one exception is a save
that changes `llm.onDevice` where `config.json` carries that block: it is refused, as on any other network,
because the file is where that block lives.

**Who can read the data folder.** On macOS, Linux and a Pi, a data folder LOAM creates is open only to the
account that runs it (mode 0700). A folder you made yourself keeps the mode you gave it, often 0755, but
what LOAM writes inside it stays private to that account: the database files, the files it writes itself
(`config.json` when it creates one, the reset journal, recovery copies), and every picture and attached
file, which are 0600 inside `avatars/` and `attachments/` folders that are 0700. LOAM also sets those two
folders back to 0700 at each start, so folders an older version made are tightened too. A `config.json`
you wrote yourself keeps your mode when LOAM rewrites it. Windows ignores these modes; there the data
folder's own permissions decide who can read it.

A node run some other way (`pnpm --filter @loam/server start`, for one) uses the **bootstrap** strategy
from the config file or **Admin → Bootstrap**:

| Strategy | How admin is claimed |
|---|---|
| `firstUser` (default) | The first person on a new network. |
| `setupCode` | A one-time code printed in the server log at start-up, entered in **Settings → Admin access**. |
| `passphrase` | A secret from the config, entered the same way. Stored hashed, never in the clear. |
| `none` | Nobody can claim admin. |

(The Android app and `loamnet` use their own `hostDevice` strategy, whatever is configured: admin comes
from the host's own screen.)

### On an address the internet can reach: not what it is for

LOAM is built for a local network: a hotspot, a venue's Wi-Fi, a LAN. Nothing stops a node from listening
on a public address (a VPS, a port forward), but then everyone who finds the address is "nearby": an `open`
join policy lets anyone in, the identity cap is per source address, and the join QR's key is only as
secret as the page you show it on. If you must run a node like that, set **Who can join** to approval,
set the connection encryption to **required** (or the Hardened profile, which does both; see
**Connections** in §4 for where each host lets you change it), hand out the
join link only to the people you mean, and expect the rate limits to be tested. It is not a hosted chat
product and is not hardened as one.

### Listening on IPv6: not for a crowd

By default the node listens on IPv4 (`HOST` defaults to `0.0.0.0`). If you make it listen on IPv6, the
limiter counts every address in one /64 as one source (`rateLimitKey` in `apps/server/src/rate-limit.ts`),
and a home or venue network usually gives all its devices the same /64. Everyone on it then shares one
budget for requests, handshakes, posts and uploads, so a crowd can use the minute up for each other. The
claim and panic attempt limits are the exception: they count each address on its own, with a coarser
bound on the whole /64. Keep a node that serves many people on IPv4.

### Behind an HTTPS reverse proxy: not supported

LOAM is meant to be reached at a plain `http://` address on the local network, and every join link and QR
it prints is `http://` on purpose (docs/08 explains why, and what protects the traffic instead). Putting a
node behind a proxy that terminates TLS for a domain name (nginx, Caddy, a tunnel service) isn't a
supported setup:

- The server only answers a `Host` that is an IP address, `localhost`, a `.local` name or its own join
  host. Any other name gets `421 host_not_allowed` unless `LOAM_JOIN_HOST` is set to it, and the proxy
  must pass the browser's `Host` header through unchanged.
- The live connection (`/ws`) is refused with a 403. The server checks that the page's `Origin` matches
  the `Host` the request came in on, port included. Behind the proxy the page's Origin is
  `https://chat.example.org`, port 443, while the server, which never sees the TLS, reads the bare
  `Host: chat.example.org` as port 80. Pages load, but nothing updates live. Requests that change something
  are checked the same way, so nothing can be posted either.
- LOAM ignores `X-Forwarded-For` and `X-Forwarded-Proto` (no `trustProxy`, so a forged header can't dodge
  the per-address limits). Every visitor looks like the proxy's address, so they all share one rate-limit
  budget, including the default of 60 new identities per 10 minutes, and the session cookie isn't
  marked `Secure`.

If you accept those limits, one workaround gets the live connection working: start the server with
`CLIENT_PORT=443` and `LOAM_JOIN_HOST=<the domain>`, and have the proxy forward WebSocket upgrades and
the original `Host`. `CLIENT_PORT` is the port LOAM advertises, and the `/ws` check also accepts an Origin
on that port. The catch is that LOAM then advertises `http://<the domain>:443` everywhere (the join link,
the QR, and the address it gives when linking networks), and that address doesn't open. Share the
`https://` address yourself, and don't use that node's QR to join or link.

## 3. Letting people in

**The code is the whole invitation.** People connect to the same Wi-Fi or hotspot, scan the code, and
LOAM opens in their browser. Nothing to install, no account, and the code carries the network's
encryption key. The page and public bootstrap load over plain HTTP. Once the secure session is established,
it encrypts messages, pictures and files (see [docs/08](08-transport-security.md)). Someone who types only
the address gets less protection: see **Connections** in [§4](#4-shaping-the-network).

- **From the host phone:** **Invite people** in the host menu shows the codes. On Hotspot there are two, the hotspot's
  Wi-Fi first and then LOAM; on Wi-Fi there's one. A network the phone hosts always requires encryption,
  so the address on its own only shows a "scan the code" screen. Under the code is the whole join link,
  key included, and **Share or copy the link** hands it to a laptop or a phone that can't scan.
  **Display mode** shows the codes full screen, as large as the screen allows, keeps the
  screen on and pins LOAM in front; press and hold to leave it. The network keeps running with the
  screen off either way. After upgrading to the release that made this the rule, anyone who had joined
  your phone's network by typing its address gets a new identity once they scan: their old name, messages
  and roles stay with the old identity. The same release moved the app's own screen from `localhost` to
  `127.0.0.1`, so on a network that keeps its data the host comes back as a new person too (admin again at
  once). Hand each private channel you own to another member before updating, so they can invite you back; an
  admin can also pass a channel's ownership to someone already in it afterwards.
- **From inside LOAM:** admins and greeters have **Invite someone** in the sidebar, with the code, a
  **Copy link** button and a note on how to join. It includes the encryption key only when that device
  joined by scanning, so a key can't be passed on second-hand.

**Approval.** On a network that approves newcomers (Private does), people who join wait on a "You're in
the queue" screen until an admin or greeter lets them in from **People and moderation → Pending
joins** (**Approve**, or **Deny**, which bans them). Give someone the **greeter** role so you aren't the
only one at the door. The host phone's code also carries an **invite code** that lets people straight
in. It changes every 10 minutes, so a photo of an old one stops working within 20, and an Emergency
reset retires them all.

## 4. Shaping the network

Everything is in the admin area, **Admin** in the sidebar (`/#/admin`, "Node configuration"), saved with
one **Save** at the bottom. Changes reach connected phones at once.

**Name.** In **Network**: shown in the sidebar and on the join screen. "Camp 3" or "Riverside Outage"
tells people they're in the right place.

**Profile.** The quickest way to a consistent setup. A named profile sets these together and locks them
until you switch back to **Custom** ([docs/09](09-security-profiles.md)):

| Profile | Who can join | Messages kept | Emergency reset from the admin area | Connections |
|---|---|---|---|---|
| **Open** / **Standard** | anyone | until deleted | off | encrypted for everyone who scans |
| **Hardened** (the Private network) | approved first | 1 hour by default (a channel can only be shorter) | on | encrypted only; others refused |
| **Custom** (the default) | your choice | your choice | your choice | your choice (see **Connections**) |

(Open and Standard currently set the same things.)

**Connections.** **Optional** encrypts messages, pictures and files for people who scan the code. It also
allows people to type the address alone. Their pictures, files and sign-in cookie travel unencrypted, so
someone listening on the Wi-Fi can copy the cookie and read or post as them. **Required** refuses
unencrypted sessions and asks people to scan the code. A secure session from a scanned code also hides
API paths after it starts. The connection key does not grant admission; the network's join policy still applies.

Android hosts always use **Required**. On a computer, **Optional** is the default. The web admin and
desktop app can select **Required** through the Hardened profile. The terminal UI's **Settings** screen
and `security.transportEncryption` in `config.json` can change it directly. Leaving Hardened for Custom
keeps **Required**. Only developer mode (`LOAM_DEV_MODE`) runs without transport encryption, and it shows
everyone a red warning ([docs/08](08-transport-security.md)).
Neither setting protects against someone on the Wi-Fi who can alter traffic while a phone loads LOAM: the
page itself arrives over plain HTTP, so they could hand that phone a changed copy (docs/08, threat 4). On an
open hotspot with strangers, that is the limit to explain to people who need to know it.

**The other settings:**

- **Messaging:** public, private and user-made channels, replies, direct messages, reactions,
  formatting, pictures and files. Turning one off stops it on the server, not just in the app.
- **Identity:** whether people can change their name and picture or upload a photo.
- **Message retention:** delete messages after a set time (blank keeps them).
- **Presence:** shows who's online. It's on by default; **turn it off when that is itself sensitive**,
  because it tells anyone watching who is here right now. The Private network has it off.

**Storage encryption on the host phone** is under **Encryption** in the host menu: **Encrypted
(recommended)** with a keystore-held key, **Encrypted, new key every start**, **Encrypted with a
passphrase** (asked at every start, never stored), or **No encryption (for testing)**, which asks you to
confirm. Encryption applies to a new database, so switching erases what's on the phone.

## 5. Managing people

**People and moderation** (`/#/people`) is for admins, moderators and greeters:

| Action | Who | Effect |
|---|---|---|
| **Ban / Unban** | admin, moderator | Takes away this identity's access and ends its sessions. On a network anyone can join, the same person can come back under a new name: a ban is not a lockout. To keep someone out, require approval to join. |
| **Shadow-ban** | admin, moderator | They can still post, but only they see their new messages. Placing or lifting it sends no update to anyone's app, theirs included. |
| **Timeout** | admin, moderator | Mutes them for up to 7 days, timed on the host's clock. |
| **Remove a message** | admin, moderator | From the report queue only, in one tap with no confirmation and no reason (the server accepts an optional reason; the app sends none). Readers see "removed by a moderator", its pictures and files are deleted, and it can't be edited, replied to or reacted to afterwards. It can't be undone. A moderator has no remove action in conversations themselves; there, only an admin or the message's author has **Delete**. The server lets a moderator or admin remove only a message they could read (a public post, or one in a conversation they are in) or one a report in their queue points at. Any other message, such as a direct message between two other people, answers as if it did not exist. |
| **Moderator / Greeter role** | admin | Moderation powers, or letting people in. |
| **Make admin** | admin | Promotes someone to admin. There's no demote: see the end of this guide. |
| **Delete a message** | admin (any), author (their own, if nobody else has replied) | Removes it here, and a linked network won't copy it back. A copy a linked network already pulled stays there: deletions aren't sent to it. |

Admins can't be moderated, and nobody can moderate themselves. Roles never travel to a linked network: a
moderator there is a stranger here.

**Reports.** Anyone can report a message or a person; reports go to the moderators. A resolved report is
deleted once its resolution is older than the network's message retention, or after 30 days on a network
that keeps messages. Open and escalated reports stay until someone resolves them. A resolved report stays
as it was resolved: resolving it again changes nothing, so no moderator can overwrite another's decision
or keep it from expiring.

Nobody can take a name another person here already has, or the assistant's, by
editing their profile, and neither can an admin editing someone else's. Names are compared without case,
extra spaces or hidden characters, so `Ana`, `ana ` and `Ana` with an invisible character added count as
the same (`display_name_taken`). The hidden characters include ones that are not formally control or
format characters but still draw nothing, such as the Hangul fillers, the blank Braille pattern,
variation selectors and tag characters; a stored name keeps them, since a variation selector is part of
some emoji. A name that shows as blank is refused. A generated picture can't copy another person's either.
The same rules apply to the author of a post that arrives from a linked network: a copied or blank name is
replaced by the generated one, and a copied generated picture or an uploaded photo is dropped. A replaced or removed
profile photo is deleted from the host at once.

Node admins manage a private channel without being in it, but they don't get to read
it, and they can't add anyone to it, themselves included. Inviting someone, approving a join request, or
handing the channel to a person outside it needs the one doing it to be in the channel already; otherwise
the answer is `channel_members_only`. An admin outside the channel can still see its name, owner and
member list, see and deny join requests, remove members, rename, archive or delete it, and hand it to
someone who is already a member. An invite or a handover naming a banned person, someone still waiting
for approval, or a mesh sender is answered as for an unknown person (`user_not_found`), so it can't be
used to learn that they exist. A reply to a post in another channel is refused as if the post didn't
exist, so a reply can't test whether a post exists in a channel you can't see.

People who reach this network only through mesh mail are not listed in People and moderation and
can't be moderated, given roles or approved there.

**Blocking** is personal, not moderation. Anyone can block someone from their direct message (and unblock
them there or in **Settings → Blocked people**). It stops direct messages both ways, and on the blocker's
phone that person's posts collapse to "Message from a blocked user" (with **Show**) and their reactions
and typing disappear. Nobody else sees the block list, it never leaves the network, and the blocked
person isn't told, though they may work it out. It doesn't replace a report: only moderators can ban,
time out or remove messages.

## 6. Linking networks

Two LOAM networks that can reach each other can share their **public channels** both ways, so separate
hotspots become one conversation. Only messages in open public channels are sent: an archived channel's
messages stay where they are. Direct messages, private channels and anything from a shadow-banned person
never leave either network.

**With a link code** (the usual way). On the network that's already running, show a link code: on the
host phone, **Invite people → Link another LOAM node → Show a link code**; in the admin area,
**Node-to-node sync → Link another node**. On the other phone, during setup choose **Join another LOAM
network** and scan it. That's all: the two networks sync from then on, with nothing to approve. A code
works once, for 10 minutes, so show it only to the phone you mean to link. The plain join code can't link
a network. If this network had no shared mesh token and no other linked network, the first link makes one
and hands it to the other side, so only the two of you can read each other's public channels over sync.

**By hand.** In **Admin → Node-to-node sync**, turn sync on and add a peer by its join address, then
**Sync now**. Each side pulls from the other only if it lists the other, so add it on both. A **shared
mesh token** limits sync to networks that know it; without one, anyone who can reach this network can read
its public channels through sync, including people you banned or haven't approved, and the Sync panel
warns you.

**What phones can do** ([docs/11](11-node-sync.md)): two phones each running a hotspot usually can't see
each other. Linking works when one network can reach the other: a phone on the other's hotspot or Wi-Fi,
or both on the same Wi-Fi. Taking turns works on every phone: join the other network's Wi-Fi for a minute
to catch up, then go back.

Linking shares your public channels with the networks you link, and a linked network keeps what it has
already pulled: an Emergency reset here doesn't reach it.

## 7. Emergency reset

Erasing a network deletes every message, person, picture and file on the host, and tells every phone
connected to it to clear its copy and show a neutral disconnected screen. A phone that was offline clears
its copy the next time it reaches the network at the same address. What it doesn't reach:

- **A copy saved under an earlier address.** The hotspot's address can change when the host phone
  restarts, and a computer that found its port taken uses the next free one. A browser keeps its copy
  under the old address until its site data is cleared.
- **Linked networks.** They keep the public channels they pulled, and hand them back (below).
- **Browsers.** Every answer the network sends under `/api/`, pictures included, tells the browser not to
  store it (`Cache-Control: no-store`), so no browser's HTTP cache holds messages or pictures. A browser's history and
  address-bar suggestions are outside LOAM's reach. With `loamnet` on an unencrypted network, the browser you
  opened as admin is an ordinary browser and keeps its own copy until the reset reaches it.
- **Backups** of the host device (Time Machine, File History and the like).

- **On the host phone:** **Emergency reset** is the last item in the host menu, in red, and also at the
  bottom of **Encryption**. Press and hold for three seconds. When it has finished, LOAM closes
  completely, and next time it opens on setup. If something couldn't be erased, the screen says so and
  stays open: closing LOAM and opening it again finishes the job.
- **From the admin area:** **Emergency Reset**, once enabled there (the Hardened profile enables it).
  The settings survive, so the network starts again empty. If this network is linked, the reset turns sync
  off and keeps the list of linked networks, and the Sync panel says so: the linked networks keep their own
  copy of the public channels, and turning sync on again can pull that copy back in. When the reset has to
  restart LOAM to replace a fixed key (the Android and desktop apps), or finishes at the next start after an
  interruption, the shared sync token and any assistant API key are left out of the restart snapshot.
  The Sync panel reports a dropped token: set it again before syncing with networks that need it. An
  assistant that relied on an API key is switched off until it is configured again. A reset that finishes
  without a restart keeps the token.
- **Without logging in:** set a **panic token** (16 characters or more) in the same panel, and a request
  to `POST /api/panic` with it erases the network, from a bookmark or another device. The token is stored
  hashed. It works only while Emergency Reset is enabled: the address answers "not found" unless both are
  set, and a token left in place after Emergency Reset is turned off looks exactly like no token. Tries are
  counted the same way whether or not a token is set, and an address over the limit gets the same "not
  found" without its token being checked. Two requests with the right token at once start one reset.

**How thorough it is.** With an encrypted database, the files are deleted and the key is replaced (on the
host phone, in the desktop app, and under `loamnet` with a key that lives only in memory), so whatever is left
on the storage can't be read. `loamnet` with a fixed passphrase deletes the files but keeps the passphrase. Without
encryption it's an ordinary delete, which can leave traces on flash storage ([docs/02](02-kill-switch.md)).

**Be honest about the limits.** This raises the bar; it doesn't guarantee safety. A host taken while it's
running, with the key in memory, can give up what it holds, and the host can always read every message.
See [`SECURITY.md`](../SECURITY.md).

## Decisions recorded here

- **No "demote admin" button.** Removing an admin means starting a new network (or an Emergency reset),
  not one admin stripping another, so two admins can't race to remove each other. Promote with care.
- **Presence defaults on, off when it matters.** Seeing who's online is useful day to day and sensitive
  when people are at risk, so the Private network turns it off.
- **Linking is between networks, not people.** A linked network's public content is trusted enough to
  import (checked against the schema; private data and moderation never cross), deletes don't travel, and
  linking deliberately shares your public channels with the networks you choose.
- **Pictures behind unguessable addresses.** Profile pictures are served under long random ids with no
  further check, matching the trusted-host model. Message attachments use the same ids but are also
  limited to the people who may read their message: public ones are open (so linked networks can copy
  them), direct-message and private-channel ones are not.
