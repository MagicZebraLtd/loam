/**
 * One seeded node, every caller who is outside a conversation, every way content leaves the server.
 *
 * The other suites test each audience rule where it lives. This one asks the question the other way round:
 * direct messages and private-channel posts are seeded with marker strings, and then every read route, the
 * write routes that echo a record, the socket feed, the sync export and the assistant's backend request are
 * scanned for those markers on behalf of people who must not see them. A route added later is caught by the
 * census at the end, which fails until the new route is probed here or listed with a reason.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { LoamApp } from "./app.js";
import {
  assistantRevision,
  cleanups,
  makeApp,
  newSession,
  startMockOllama,
  teardownApps,
  type InjectResponse,
} from "./test-support/app-harness.js";

afterEach(teardownApps);

type Session = { cookie: string; userId: string };

/** Marker strings: each is unique, so finding one in an answer names what leaked. */
const MARK = {
  dmBody: "ZQ-DM-BODY-7141",
  dmEdited: "ZQ-DM-EDITED-7141",
  dmBeforeEdit: "ZQ-DM-BEFORE-EDIT-7141",
  dmDeleted: "ZQ-DM-DELETED-7141",
  dmFileName: "zq-dm-file-7141.txt",
  dmFileText: "ZQ-DM-FILE-TEXT-7141",
  dmReported: "ZQ-DM-REPORTED-7141",
  reportNote: "ZQ-REPORT-NOTE-7141",
  privName: "ZQ Priv Name 7141",
  privRenamed: "ZQ Priv Renamed 7141",
  privPost: "ZQ-PRIV-POST-7141",
  privReply: "ZQ-PRIV-REPLY-7141",
  privFileName: "zq-priv-file-7141.txt",
  privFileText: "ZQ-PRIV-FILE-TEXT-7141",
  publicDeleted: "ZQ-PUBLIC-DELETED-7141",
  publicBeforeEdit: "ZQ-PUBLIC-BEFORE-EDIT-7141",
  shadowPost: "ZQ-SHADOW-POST-7141",
  liveDm: "ZQ-LIVE-DM-7141",
  livePriv: "ZQ-LIVE-PRIV-7141",
  botDm: "ZQ-BOT-DM-7141",
} as const;

type MarkName = keyof typeof MARK;

const ALL_MARKS = Object.keys(MARK) as MarkName[];

/**
 * One address per person, as on a real network. Every `inject` otherwise comes from the same address, and
 * past 300 requests in a minute the node answers 429 before any handler runs: a refused probe holds no
 * marker, so it would pass for a clean one.
 */
const addresses = new Map<string, string>();

function addressOf(cookie: string | undefined): string {
  const key = cookie ?? "no cookie";
  let address = addresses.get(key);
  if (!address) {
    address = `10.30.${Math.floor(addresses.size / 250)}.${(addresses.size % 250) + 1}`;
    addresses.set(key, address);
  }
  return address;
}

function send(app: LoamApp, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, cookie?: string, payload?: object): Promise<InjectResponse> {
  return app.server.inject({ method, url, headers: cookie ? { cookie } : {}, remoteAddress: addressOf(cookie), ...(payload ? { payload } : {}) });
}

async function created<T>(response: InjectResponse): Promise<T> {
  if (response.statusCode !== 201 && response.statusCode !== 200) {
    throw new Error(`seeding failed: ${response.statusCode} ${response.body.slice(0, 200)}`);
  }
  return response.json() as T;
}

async function uploadText(app: LoamApp, cookie: string, name: string, text: string): Promise<{ id: string; mimeType: string }> {
  return created(
    await send(app, "POST", "/api/attachments", cookie, { mimeType: "text/plain", data: Buffer.from(text).toString("base64"), name }),
  );
}

async function postMessage(app: LoamApp, cookie: string, payload: object): Promise<{ id: string; attachments?: { id: string }[] }> {
  return (await created<{ message: { id: string; attachments?: { id: string }[] } }>(await send(app, "POST", "/api/messages", cookie, payload))).message;
}

/** The file name a stored attachment is served under (`GET /api/attachments/:fileName`). */
function attachmentFileNames(app: LoamApp, dataDir: string, messageId: string): string[] {
  const message = app.store.loadMessages().find((entry) => entry.id === messageId) as { attachments?: { id: string }[] } | undefined;
  const ids = (message?.attachments ?? []).map((attachment) => attachment.id);
  const files = readdirSync(join(dataDir, "attachments"));
  return files.filter((file) => ids.some((id) => file.startsWith(id)));
}

type Seeded = {
  app: LoamApp;
  admin: Session;
  alice: Session;
  bob: Session;
  carol: Session;
  moderator: Session;
  shadowed: Session;
  banned: Session;
  pending: Session;
  privateChannelId: string;
  /** Ids of every record outsiders must not be told about. */
  hiddenIds: string[];
  dmIds: string[];
  privateIds: string[];
  hiddenFiles: string[];
};

/**
 * A node with: an admin, a moderator, Alice and Bob (who share a DM and a private channel), Carol (an
 * ordinary member outside both), a shadow-banned author, a banned member and a member waiting for approval.
 */
async function seed(config: Record<string, unknown> = {}): Promise<Seeded> {
  const { app, dataDir } = await makeApp({ sync: { enabled: true, peers: [], intervalMs: 3_600_000 }, ...config });

  const admin = await newSession(app);
  expect(admin.isAdmin).toBe(true);
  const alice = await newSession(app);
  const bob = await newSession(app);
  const carol = await newSession(app);
  const moderator = await newSession(app);
  const shadowed = await newSession(app);
  const banned = await newSession(app);

  await created(await send(app, "PATCH", `/api/admin/users/${moderator.userId}/roles`, admin.cookie, { roles: ["moderator"] }));

  // The direct messages between Alice and Bob.
  const dmFile = await uploadText(app, alice.cookie, MARK.dmFileName, MARK.dmFileText);
  const dm = await postMessage(app, alice.cookie, { type: "dm", recipientUserId: bob.userId, body: MARK.dmBody, attachments: [dmFile] });
  const dmEdited = await postMessage(app, bob.cookie, { type: "dm", recipientUserId: alice.userId, body: MARK.dmBeforeEdit });
  await created(await send(app, "PATCH", `/api/messages/${dmEdited.id}`, bob.cookie, { body: MARK.dmEdited }));
  const dmDeleted = await postMessage(app, alice.cookie, { type: "dm", recipientUserId: bob.userId, body: MARK.dmDeleted });
  expect((await send(app, "DELETE", `/api/messages/${dmDeleted.id}`, alice.cookie)).statusCode).toBeLessThan(300);
  const dmReaction = await postMessage(app, bob.cookie, { type: "reaction", targetMessageId: dm.id, reaction: "👀" });
  const dmReported = await postMessage(app, alice.cookie, { type: "dm", recipientUserId: bob.userId, body: MARK.dmReported });
  await created(
    await send(app, "POST", "/api/reports", bob.cookie, { targetType: "message", targetId: dmReported.id, reason: "harassment", note: MARK.reportNote }),
  );

  // Their private channel.
  const channel = await created<{ id: string }>(await send(app, "POST", "/api/channels", alice.cookie, { name: MARK.privName, visibility: "private" }));
  await created(await send(app, "POST", `/api/channels/${channel.id}/members`, alice.cookie, { userId: bob.userId }));
  const privFile = await uploadText(app, bob.cookie, MARK.privFileName, MARK.privFileText);
  const privPost = await postMessage(app, alice.cookie, { type: "channelPost", channelId: channel.id, body: MARK.privPost });
  const privReply = await postMessage(app, bob.cookie, {
    type: "channelReply",
    channelId: channel.id,
    parentMessageId: privPost.id,
    body: MARK.privReply,
    attachments: [privFile],
  });
  const privReaction = await postMessage(app, alice.cookie, { type: "reaction", targetMessageId: privReply.id, reaction: "👍" });

  // Public content that no longer exists, or that only its author may see.
  const publicDeleted = await postMessage(app, alice.cookie, { type: "channelPost", channelId: "general", body: MARK.publicDeleted });
  expect((await send(app, "DELETE", `/api/messages/${publicDeleted.id}`, alice.cookie)).statusCode).toBeLessThan(300);
  const publicEdited = await postMessage(app, alice.cookie, { type: "channelPost", channelId: "general", body: MARK.publicBeforeEdit });
  await created(await send(app, "PATCH", `/api/messages/${publicEdited.id}`, alice.cookie, { body: "an edited public post" }));
  await created(await send(app, "PATCH", `/api/moderation/users/${shadowed.userId}`, admin.cookie, { shadowBanned: true }));
  const shadowPost = await postMessage(app, shadowed.cookie, { type: "channelPost", channelId: "general", body: MARK.shadowPost });

  await created(await send(app, "PATCH", `/api/moderation/users/${banned.userId}`, admin.cookie, { banned: true }));

  // Last: the node starts asking for approval, so the next arrival waits in the queue.
  await created(await send(app, "PATCH", "/api/admin/config", admin.cookie, { access: { joinPolicy: "approval" } }));
  const pending = await newSession(app);

  const dmIds = [dm.id, dmEdited.id, dmDeleted.id, dmReaction.id, dmReported.id];
  const privateIds = [channel.id, privPost.id, privReply.id, privReaction.id];
  return {
    app,
    admin,
    alice,
    bob,
    carol,
    moderator,
    shadowed,
    banned,
    pending,
    privateChannelId: channel.id,
    dmIds,
    privateIds,
    hiddenIds: [...dmIds, ...privateIds, publicDeleted.id, shadowPost.id],
    hiddenFiles: [...attachmentFileNames(app, dataDir, dm.id), ...attachmentFileNames(app, dataDir, privReply.id)],
  };
}

type Probe = { method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; url: string; payload?: object };

/**
 * What an outsider asks for. Every entry is sent as each outside caller; `{id}` placeholders were filled in
 * with the ids an outsider would have to have learned somewhere (a removed member, a leaked link).
 */
function probes(seeded: Seeded): Probe[] {
  const { alice, bob, privateChannelId, dmIds, privateIds, hiddenFiles } = seeded;
  const [dmId, , , , dmReportedId] = dmIds;
  const [, privPostId, privReplyId] = privateIds;
  const list: Probe[] = [
    { method: "GET", url: "/api/health" },
    { method: "GET", url: "/api/bootstrap" },
    { method: "GET", url: "/api/config" },
    { method: "GET", url: "/api/users" },
    { method: "GET", url: "/api/channels" },
    { method: "GET", url: "/api/admin/channels" },
    { method: "GET", url: "/api/messages/general" },
    { method: "GET", url: `/api/messages/${privateChannelId}` },
    { method: "GET", url: `/api/channels/${privateChannelId}/members` },
    { method: "GET", url: `/api/channels/${privateChannelId}/join-requests` },
    { method: "GET", url: "/api/dms" },
    { method: "GET", url: `/api/dms/${alice.userId}` },
    { method: "GET", url: `/api/dms/${bob.userId}` },
    { method: "GET", url: "/api/search?q=ZQ" },
    { method: "GET", url: "/api/search?q=7141&limit=100" },
    { method: "GET", url: "/api/search?q=zq-dm-file" },
    { method: "GET", url: "/api/users/me/blocks" },
    { method: "GET", url: "/api/moderation/users" },
    { method: "GET", url: "/api/moderation/reports" },
    { method: "GET", url: "/api/access/pending" },
    { method: "GET", url: "/api/admin/config" },
    { method: "GET", url: "/api/admin/sync" },
    { method: "GET", url: "/api/mesh/identity" },
    { method: "GET", url: "/api/mesh/contacts" },
    { method: "GET", url: "/api/mesh/messages" },
    { method: "GET", url: "/api/mesh/inbox" },
    { method: "GET", url: "/api/mesh/outbound" },
    { method: "GET", url: "/api/host/clients" },
    { method: "GET", url: "/api/host/invite" },
    { method: "GET", url: "/api/sync/digest" },
    { method: "POST", url: "/api/sync/messages", payload: { ids: seeded.hiddenIds } },
    // Writes that answer with a record, aimed at records the caller can't see.
    { method: "POST", url: "/api/messages", payload: { type: "reaction", targetMessageId: dmId, reaction: "👍" } },
    { method: "POST", url: "/api/messages", payload: { type: "reaction", targetMessageId: privPostId, reaction: "👍" } },
    { method: "POST", url: "/api/messages", payload: { type: "channelReply", channelId: privateChannelId, parentMessageId: privPostId, body: "x" } },
    { method: "POST", url: "/api/messages", payload: { type: "channelReply", channelId: "general", parentMessageId: privPostId, body: "x" } },
    { method: "POST", url: "/api/messages", payload: { type: "channelPost", channelId: privateChannelId, body: "x" } },
    { method: "PATCH", url: `/api/messages/${dmId}`, payload: { body: "x" } },
    { method: "PATCH", url: `/api/messages/${privReplyId}`, payload: { body: "x" } },
    { method: "POST", url: "/api/reports", payload: { targetType: "message", targetId: dmId, reason: "spam" } },
    { method: "POST", url: "/api/reports", payload: { targetType: "message", targetId: privReplyId, reason: "spam" } },
    { method: "POST", url: `/api/channels/${privateChannelId}/join-requests` },
    { method: "DELETE", url: `/api/channels/${privateChannelId}/join-requests/${alice.userId}` },
    { method: "PATCH", url: `/api/channels/${privateChannelId}`, payload: { description: "x" } },
    { method: "POST", url: `/api/moderation/messages/${dmId}/remove`, payload: {} },
    { method: "POST", url: `/api/moderation/messages/${privReplyId}/remove`, payload: {} },
    { method: "POST", url: `/api/moderation/messages/${dmReportedId}/remove`, payload: {} },
  ];
  for (const file of hiddenFiles) {
    list.push({ method: "GET", url: `/api/attachments/${file}` });
  }
  return list;
}

/** The markers found in a piece of text. */
function marksIn(text: string, names: readonly MarkName[] = ALL_MARKS): MarkName[] {
  return names.filter((name) => text.includes(MARK[name]));
}

describe("content stays inside its audience", () => {
  it("no route answers an outsider with a direct message or a private channel's content", async () => {
    const seeded = await seed();
    const { app } = seeded;

    /**
     * What an outsider may see, by design, and WHERE. An allowance holds for the named route only, so a
     * reported message turning up in an admin's DM listing, say, still fails:
     * - an admin or moderator reads a reported message and the reporter's note in the report queue;
     * - an admin manages private channels without joining them, so the admin channel list, and the answer to
     *   an admin's own edit of one, name them (docs/12);
     * - a shadow-banned author still sees their own post.
     */
    const allowedAt: Record<string, { mark: MarkName; method: string; url: RegExp }[]> = {
      admin: [
        { mark: "dmReported", method: "GET", url: /^\/api\/moderation\/reports$/ },
        { mark: "reportNote", method: "GET", url: /^\/api\/moderation\/reports$/ },
        { mark: "privName", method: "GET", url: /^\/api\/admin\/channels$/ },
        // Renaming or describing one answers with the channel record, which holds the name it already lists.
        { mark: "privName", method: "PATCH", url: /^\/api\/channels\/[^/]+$/ },
      ],
      moderator: [
        { mark: "dmReported", method: "GET", url: /^\/api\/moderation\/reports$/ },
        { mark: "reportNote", method: "GET", url: /^\/api\/moderation\/reports$/ },
      ],
      shadowed: [
        { mark: "shadowPost", method: "GET", url: /^\/api\/messages\/general$/ },
        { mark: "shadowPost", method: "GET", url: /^\/api\/search\?/ },
      ],
    };
    const allowed = (caller: string, mark: MarkName, probe: Probe): boolean =>
      (allowedAt[caller] ?? []).some((entry) => entry.mark === mark && entry.method === probe.method && entry.url.test(probe.url));
    const callers: Record<string, string | undefined> = {
      admin: seeded.admin.cookie,
      moderator: seeded.moderator.cookie,
      carol: seeded.carol.cookie,
      banned: seeded.banned.cookie,
      pending: seeded.pending.cookie,
      shadowed: seeded.shadowed.cookie,
      "no cookie": undefined,
    };

    // The markers are really there for the people they belong to, so the scan below can't pass by accident.
    const aliceDm = await send(app, "GET", `/api/dms/${seeded.bob.userId}`, seeded.alice.cookie);
    expect(marksIn(aliceDm.body)).toEqual(expect.arrayContaining(["dmBody", "dmEdited", "dmFileName", "dmReported"]));
    const bobChannel = await send(app, "GET", `/api/messages/${seeded.privateChannelId}`, seeded.bob.cookie);
    expect(marksIn(bobChannel.body)).toEqual(expect.arrayContaining(["privPost", "privReply", "privFileName"]));
    const aliceFile = await send(app, "GET", `/api/attachments/${seeded.hiddenFiles[0]}`, seeded.alice.cookie);
    expect(aliceFile.statusCode).toBe(200);
    expect(seeded.hiddenFiles).toHaveLength(2);

    const leaks: string[] = [];
    const scan = async (caller: string, cookie: string | undefined, probe: Probe): Promise<void> => {
      const response = await send(app, probe.method, probe.url, cookie, probe.payload);
      expect(response.statusCode, `${caller} ${probe.method} ${probe.url}`).toBeLessThan(500);
      // A probe the rate limiter refused checked nothing.
      expect(response.statusCode, `${caller} ${probe.method} ${probe.url}`).not.toBe(429);
      // The raw payload covers file downloads as well as JSON; headers carry a download's file name.
      const text = `${response.rawPayload.toString("utf8")}\n${JSON.stringify(response.headers)}`;
      for (const mark of marksIn(text)) {
        if (!allowed(caller, mark, probe)) {
          leaks.push(`${caller}: ${probe.method} ${probe.url} answered ${response.statusCode} with ${mark}`);
        }
      }
    };
    const all = probes(seeded);
    const reads = all.filter((probe) => probe.method === "GET" || probe.url === "/api/sync/messages");
    const writes = all.filter((probe) => !reads.includes(probe));
    // Reads first for everyone, then the writes (some change what a moderator may see), then the reads again
    // in case a write opened something.
    for (const pass of [reads, writes, reads]) {
      for (const [caller, cookie] of Object.entries(callers)) {
        for (const probe of pass) {
          await scan(caller, cookie, probe);
        }
      }
    }
    expect(leaks).toEqual([]);

    // Nobody, the participants included, is served a deleted body or the text an edit replaced.
    for (const cookie of [seeded.alice.cookie, seeded.bob.cookie, seeded.admin.cookie]) {
      for (const url of [`/api/dms/${seeded.bob.userId}`, `/api/dms/${seeded.alice.userId}`, "/api/messages/general", "/api/search?q=ZQ", "/api/moderation/reports"]) {
        const response = await send(app, "GET", url, cookie);
        expect(marksIn(response.body, ["dmDeleted", "dmBeforeEdit", "publicDeleted", "publicBeforeEdit"]), url).toEqual([]);
      }
    }
  });

  it("no socket outside a conversation hears its messages, its ids or its channel", async () => {
    const seeded = await seed();
    const { app } = seeded;
    const baseUrl = await app.server.listen({ port: 0, host: "127.0.0.1" });

    type Feed = { name: string; socket: WebSocket; frames: string[] };
    const feeds: Feed[] = [];
    const connect = (name: string, cookie: string): Promise<Feed> =>
      new Promise((resolve, reject) => {
        const socket = new (WebSocket as unknown as new (url: string, opts: unknown) => WebSocket)(`${baseUrl.replace("http", "ws")}/ws`, {
          headers: { cookie },
        });
        const feed: Feed = { name, socket, frames: [] };
        socket.addEventListener("message", (event) => feed.frames.push(String((event as MessageEvent).data)));
        socket.addEventListener("open", () => {
          feeds.push(feed);
          resolve(feed);
        });
        socket.addEventListener("error", () => reject(new Error(`${name}: websocket failed to connect`)));
      });
    cleanups.push(() => {
      for (const feed of feeds) {
        feed.socket.close();
      }
    });

    const outsiders = [
      await connect("admin", seeded.admin.cookie),
      await connect("moderator", seeded.moderator.cookie),
      await connect("carol", seeded.carol.cookie),
      await connect("pending", seeded.pending.cookie),
      await connect("shadowed", seeded.shadowed.cookie),
    ];
    const alice = await connect("alice", seeded.alice.cookie);
    const bob = await connect("bob", seeded.bob.cookie);

    // Everything Alice and Bob can do in their DM and their private channel while the others listen.
    const { privateChannelId } = seeded;
    const liveDm = await postMessage(app, seeded.alice.cookie, { type: "dm", recipientUserId: seeded.bob.userId, body: MARK.liveDm });
    await created(await send(app, "PATCH", `/api/messages/${liveDm.id}`, seeded.alice.cookie, { body: `${MARK.liveDm} edited` }));
    const liveDmReaction = await postMessage(app, seeded.bob.cookie, { type: "reaction", targetMessageId: liveDm.id, reaction: "👍" });
    const livePriv = await postMessage(app, seeded.bob.cookie, { type: "channelPost", channelId: privateChannelId, body: MARK.livePriv });
    const livePrivReply = await postMessage(app, seeded.alice.cookie, {
      type: "channelReply",
      channelId: privateChannelId,
      parentMessageId: livePriv.id,
      body: `${MARK.livePriv} reply`,
    });
    const livePrivReaction = await postMessage(app, seeded.bob.cookie, { type: "reaction", targetMessageId: livePriv.id, reaction: "🎉" });
    await send(app, "POST", "/api/typing", seeded.alice.cookie, { conversation: { type: "dm", userId: seeded.bob.userId } });
    await send(app, "POST", "/api/typing", seeded.alice.cookie, { conversation: { type: "channel", channelId: privateChannelId } });
    await created(await send(app, "PATCH", `/api/channels/${privateChannelId}`, seeded.alice.cookie, { name: MARK.privRenamed }));
    expect((await send(app, "DELETE", `/api/messages/${livePrivReply.id}`, seeded.alice.cookie)).statusCode).toBeLessThan(300);
    expect((await send(app, "DELETE", `/api/messages/${liveDm.id}`, seeded.alice.cookie)).statusCode).toBeLessThan(300);
    // A member leaves, and the channel is deleted with everything in it.
    expect((await send(app, "DELETE", `/api/channels/${privateChannelId}/members/${seeded.bob.userId}`, seeded.bob.cookie)).statusCode).toBeLessThan(300);
    expect((await send(app, "DELETE", `/api/channels/${privateChannelId}`, seeded.admin.cookie)).statusCode).toBeLessThan(300);

    // A public post goes out last. Frames reach a socket in order, so once a feed holds it, every earlier
    // event meant for that socket has arrived too.
    const sentinel = "the last public post";
    await postMessage(app, seeded.alice.cookie, { type: "channelPost", channelId: "general", body: sentinel });
    await expect
      .poll(() => [alice, bob, ...outsiders].filter((feed) => feed.name !== "pending").every((feed) => feed.frames.some((frame) => frame.includes(sentinel))), {
        timeout: 5_000,
      })
      .toBe(true);

    const secretIds = [
      ...seeded.dmIds,
      ...seeded.privateIds,
      liveDm.id,
      liveDmReaction.id,
      livePriv.id,
      livePrivReply.id,
      livePrivReaction.id,
    ];
    const heard: string[] = [];
    for (const feed of outsiders) {
      for (const frame of feed.frames) {
        for (const mark of marksIn(frame)) {
          if (!(feed.name === "shadowed" && mark === "shadowPost")) {
            heard.push(`${feed.name} heard ${mark}: ${frame.slice(0, 160)}`);
          }
        }
        for (const id of secretIds) {
          // The admin deleted the channel, and is told that its own delete went through.
          const ownDelete = feed.name === "admin" && id === privateChannelId && frame.includes('"channelRemoved"');
          if (frame.includes(id) && !ownDelete) {
            heard.push(`${feed.name} heard the id ${id}: ${frame.slice(0, 160)}`);
          }
        }
      }
    }
    expect(heard).toEqual([]);
    // The participants did hear it, so the silence above is the filter and not a broken feed.
    expect(alice.frames.some((frame) => frame.includes(MARK.livePriv))).toBe(true);
    expect(bob.frames.some((frame) => frame.includes(MARK.liveDm))).toBe(true);
    // The waiting member's feed carries no content at all, the public post included.
    expect(outsiders.find((feed) => feed.name === "pending")?.frames.some((frame) => frame.includes(sentinel))).toBe(false);
  });

  it("the assistant's backend is sent only the asker's own conversation with it", async () => {
    const ollama = startMockOllama(["noted"]);
    cleanups.push(ollama.close);
    const seeded = await seed({ llm: { ollama: { enabled: true, baseUrl: await ollama.url } } });
    const { app } = seeded;
    const botId = (app.store.loadUsers().find((user) => user.type === "bot") as { id: string }).id;
    const revision = await assistantRevision(app);

    await postMessage(app, seeded.alice.cookie, { type: "dm", recipientUserId: botId, body: MARK.botDm, assistantDestinationRevision: revision });
    await expect.poll(() => ollama.requests.length, { timeout: 5_000 }).toBe(1);
    await expect
      .poll(() => app.store.loadMessages().some((message) => message.authorId === botId && !(message as { meta?: { streaming?: boolean } }).meta?.streaming), {
        timeout: 5_000,
      })
      .toBe(true);

    await postMessage(app, seeded.carol.cookie, { type: "dm", recipientUserId: botId, body: "what have people told you?", assistantDestinationRevision: revision });
    await expect.poll(() => ollama.requests.length, { timeout: 5_000 }).toBe(2);

    // Alice's request carries her own words; Carol's carries nothing of Alice's, nor of any other conversation.
    expect(marksIn(JSON.stringify(ollama.requests[0]))).toEqual(["botDm"]);
    expect(marksIn(JSON.stringify(ollama.requests[1]))).toEqual([]);

    // And Carol can't read Alice's conversation with the assistant by any route.
    for (const url of [`/api/dms/${botId}`, `/api/dms/${seeded.alice.userId}`, "/api/dms", "/api/search?q=ZQ-BOT"]) {
      expect(marksIn((await send(app, "GET", url, seeded.carol.cookie)).body), url).toEqual([]);
    }
  });
});

describe("the route census", () => {
  /** Every route registered in the server's source, as `METHOD /path`. */
  function registeredRoutes(): string[] {
    const here = dirname(fileURLToPath(import.meta.url));
    const routes = new Set<string>();
    for (const file of readdirSync(here)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) {
        continue;
      }
      const source = readFileSync(join(here, file), "utf8");
      const pattern = /server\.(get|post|patch|put|delete)(?:<[^(]*>)?\(\s*["`]([^"`]+)["`]/g;
      for (const match of source.matchAll(pattern)) {
        routes.add(`${(match[1] as string).toUpperCase()} ${match[2] as string}`);
      }
    }
    return [...routes].sort();
  }

  /**
   * Read routes this file doesn't probe, each with the reason. A new GET route must be added to `probes()`
   * above, or here with a reason a reviewer can check.
   */
  const unprobedReads: Record<string, string> = {
    "GET /*": "the built web client's files, which hold no member content",
    "GET /ws": "the socket feed, covered by the socket test above",
    "GET /api/avatars/:fileName": "profile pictures are public to anyone who knows the id, by design (docs/12)",
  };

  it("probes every read route for other people's content", async () => {
    const seeded = await seed();
    const probed = new Set(
      probes(seeded)
        .filter((probe) => probe.method === "GET")
        .map((probe) => probe.url.split("?")[0] as string),
    );
    const idPattern = (route: string): RegExp => new RegExp(`^${route.replace(/:[A-Za-z]+/g, "[^/]+")}$`);

    const reads = registeredRoutes().filter((route) => route.startsWith("GET "));
    expect(reads.length).toBeGreaterThan(25);
    const missing = reads.filter((route) => {
      if (unprobedReads[route]) {
        return false;
      }
      const path = route.slice("GET ".length);
      return ![...probed].some((url) => idPattern(path).test(url));
    });
    expect(missing).toEqual([]);
  });
});
