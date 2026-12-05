/**
 * A node that restarts serves what it served before.
 *
 * Reads come from in-memory mirrors and every change is written through to the database, so the two can part
 * company in one way only: a route that changes memory and forgets the disk (or the reverse). The other suites
 * check the routes one by one; this one does a wide set of ordinary things on one node (people, roles,
 * moderation, channels, rosters, messages, reactions, edits, deletes, files, reports, blocks, settings), asks
 * every read route as every person, restarts the node on the same folder, and asks again. Whatever differs
 * is state that changes at a restart.
 */
import { afterEach, describe, expect, it } from "vitest";

import type { LoamApp } from "./app.js";
import { makeApp, newSession, reopenApp, teardownApps, type InjectResponse } from "./test-support/app-harness.js";

afterEach(teardownApps);

type Session = { cookie: string; userId: string };

/** One address per person, as on a real network, so the per-address request budget never answers for the node. */
const addresses = new Map<string, string>();

function addressOf(cookie: string): string {
  let address = addresses.get(cookie);
  if (!address) {
    address = `10.20.0.${addresses.size + 1}`;
    addresses.set(cookie, address);
  }
  return address;
}

function send(app: LoamApp, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, cookie: string, payload?: object): Promise<InjectResponse> {
  return app.server.inject({ method, url, headers: { cookie }, remoteAddress: addressOf(cookie), ...(payload ? { payload } : {}) });
}

/** Send a change that must be accepted: a refused one would quietly shrink what this test covers. */
async function change(app: LoamApp, method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, cookie: string, payload?: object): Promise<InjectResponse> {
  const response = await send(app, method, url, cookie, payload);
  expect(response.statusCode, `${method} ${url}: ${response.body.slice(0, 160)}`).toBeLessThan(300);
  return response;
}

async function post(app: LoamApp, cookie: string, payload: object): Promise<string> {
  return ((await change(app, "POST", "/api/messages", cookie, payload)).json() as { message: { id: string } }).message.id;
}

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Fields that are the node's clock or this boot's own, not stored state. */
const VOLATILE_KEYS = new Set(["serverTime", "transportPublicKey", "joinUrl"]);

function stable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stable);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !VOLATILE_KEYS.has(key))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stable(entry)]),
    );
  }
  return value;
}

describe("a restart", () => {
  it("serves every person what it served them before", async () => {
    const { app, dataDir } = await makeApp({
      killSwitch: { enabled: true },
      features: { enableLocationSharing: true },
      identity: { allowUserDisplayNameEdit: true, allowUserAvatarEdit: true, allowUserAvatarUpload: true },
    });
    const admin: Session = await newSession(app);
    const alice: Session = await newSession(app);
    const bob: Session = await newSession(app);
    const carol: Session = await newSession(app);
    const moderator: Session = await newSession(app);
    const greeter: Session = await newSession(app);
    const promoted: Session = await newSession(app);
    const banned: Session = await newSession(app);
    const shadowed: Session = await newSession(app);
    const timedOut: Session = await newSession(app);

    // People: roles, a second admin, moderation states, profile edits, an uploaded picture.
    await change(app, "PATCH", `/api/admin/users/${moderator.userId}/roles`, admin.cookie, { roles: ["moderator"] });
    await change(app, "PATCH", `/api/admin/users/${greeter.userId}/roles`, admin.cookie, { roles: ["greeter"] });
    await change(app, "POST", `/api/admin/users/${promoted.userId}/promote`, admin.cookie);
    await change(app, "PATCH", "/api/users/me", alice.cookie, { displayName: "Alice of the north gate" });
    await change(app, "PUT", "/api/users/me/avatar-image", bob.cookie, { mimeType: "image/png", data: TINY_PNG });
    await change(app, "PATCH", `/api/users/${carol.userId}`, admin.cookie, { displayName: "Carol, renamed by an admin" });
    await change(app, "PATCH", `/api/moderation/users/${shadowed.userId}`, moderator.cookie, { shadowBanned: true });
    await change(app, "PATCH", `/api/moderation/users/${timedOut.userId}`, moderator.cookie, { timeoutMs: 3_600_000 });

    // Channels: public and private, their settings, rosters, a join request, a hand-over, one deleted.
    const publicChannel = ((await change(app, "POST", "/api/channels", alice.cookie, { name: "Water point" })).json() as { id: string }).id;
    await change(app, "PATCH", `/api/channels/${publicChannel}`, alice.cookie, { description: "Where the tanker stops", pinned: true });
    await change(app, "PATCH", `/api/channels/${publicChannel}`, admin.cookie, { messageTtlMs: 86_400_000 });
    const privateChannel = ((await change(app, "POST", "/api/channels", alice.cookie, { name: "Night shift", visibility: "private" })).json() as { id: string }).id;
    await change(app, "POST", `/api/channels/${privateChannel}/members`, alice.cookie, { userId: bob.userId });
    await change(app, "POST", `/api/channels/${privateChannel}/members`, alice.cookie, { userId: carol.userId });
    await change(app, "DELETE", `/api/channels/${privateChannel}/members/${carol.userId}`, alice.cookie);
    await change(app, "PATCH", `/api/channels/${privateChannel}`, alice.cookie, { allowJoinRequests: true });
    await change(app, "POST", `/api/channels/${privateChannel}/join-requests`, carol.cookie);
    await change(app, "POST", `/api/channels/${privateChannel}/transfer`, alice.cookie, { userId: bob.userId });
    const archived = ((await change(app, "POST", "/api/channels", bob.cookie, { name: "Yesterday" })).json() as { id: string }).id;
    await post(app, bob.cookie, { type: "channelPost", channelId: archived, body: "kept for the record" });
    await change(app, "PATCH", `/api/channels/${archived}`, bob.cookie, { archived: true });
    const doomed = ((await change(app, "POST", "/api/channels", bob.cookie, { name: "Mistake" })).json() as { id: string }).id;
    await post(app, bob.cookie, { type: "channelPost", channelId: doomed, body: "goes with its channel" });
    await change(app, "DELETE", `/api/channels/${doomed}`, admin.cookie);

    // Messages: posts, replies, DMs, a file, a place, reactions on and off, an edit, deletes, a removal.
    const upload = (
      await change(app, "POST", "/api/attachments", alice.cookie, { mimeType: "text/plain", data: Buffer.from("rota").toString("base64"), name: "rota.txt" })
    ).json() as { id: string; mimeType: string };
    const root = await post(app, alice.cookie, { type: "channelPost", channelId: publicChannel, body: "tanker at nine", attachments: [upload] });
    const reply = await post(app, bob.cookie, { type: "channelReply", channelId: publicChannel, parentMessageId: root, body: "bring cans" });
    await post(app, carol.cookie, { type: "channelPost", channelId: "general", body: "meet here", location: { latitude: 51.5, longitude: -0.12, label: "north gate" } });
    await post(app, carol.cookie, { type: "reaction", targetMessageId: root, reaction: "👍", on: true });
    await post(app, bob.cookie, { type: "reaction", targetMessageId: root, reaction: "👍", on: true });
    await change(app, "POST", "/api/messages", bob.cookie, { type: "reaction", targetMessageId: root, reaction: "👍", on: false });
    await change(app, "PATCH", `/api/messages/${reply}`, bob.cookie, { body: "bring two cans" });
    const gone = await post(app, alice.cookie, { type: "channelPost", channelId: publicChannel, body: "posted by mistake" });
    await change(app, "DELETE", `/api/messages/${gone}`, alice.cookie);
    const removed = await post(app, carol.cookie, { type: "channelPost", channelId: "general", body: "something a moderator takes down" });
    await change(app, "POST", `/api/moderation/messages/${removed}/remove`, moderator.cookie, { reason: "off-topic" });
    await post(app, shadowed.cookie, { type: "channelPost", channelId: "general", body: "seen only by its author" });
    const dm = await post(app, alice.cookie, { type: "dm", recipientUserId: bob.userId, body: "can you cover tonight?" });
    await post(app, bob.cookie, { type: "dm", recipientUserId: alice.userId, body: "yes" });
    await post(app, bob.cookie, { type: "reaction", targetMessageId: dm, reaction: "👀", on: true });
    await post(app, bob.cookie, { type: "channelPost", channelId: privateChannel, body: "keys are with the porter" });

    // Reports, blocks, a ban, the approval queue, settings.
    await change(app, "POST", "/api/reports", carol.cookie, { targetType: "message", targetId: root, reason: "spam", note: "twice today" });
    const escalated = ((await change(app, "POST", "/api/reports", bob.cookie, { targetType: "user", targetId: carol.userId, reason: "harassment" })).json() as { id: string }).id;
    await change(app, "POST", `/api/moderation/reports/${escalated}/resolve`, moderator.cookie, { resolution: "escalated" });
    await change(app, "PUT", `/api/users/me/blocks/${carol.userId}`, alice.cookie);
    await change(app, "PUT", `/api/users/me/blocks/${bob.userId}`, carol.cookie);
    await change(app, "DELETE", `/api/users/me/blocks/${bob.userId}`, carol.cookie);
    await change(app, "PATCH", `/api/moderation/users/${banned.userId}`, admin.cookie, { banned: true });
    await change(app, "PATCH", "/api/admin/config", admin.cookie, {
      node: { name: "Camp three" },
      access: { joinPolicy: "approval" },
      retention: { messageTtlMs: 7 * 86_400_000 },
      features: { enableReactions: true, enableUserChannels: false },
    });
    const waiting: Session = await newSession(app);
    const approved: Session = await newSession(app);
    const denied: Session = await newSession(app);
    await change(app, "POST", `/api/access/users/${approved.userId}/approve`, greeter.cookie);
    await change(app, "POST", `/api/access/users/${denied.userId}/deny`, greeter.cookie);

    const people: Record<string, Session> = { admin, alice, bob, carol, moderator, greeter, promoted, banned, shadowed, timedOut, waiting, approved, denied };
    const reads = [
      "/api/config",
      "/api/users",
      "/api/channels",
      "/api/admin/channels",
      "/api/admin/config",
      "/api/admin/sync",
      "/api/dms",
      `/api/dms/${alice.userId}`,
      `/api/dms/${bob.userId}`,
      "/api/messages/general",
      "/api/messages/announcements",
      `/api/messages/${publicChannel}`,
      `/api/messages/${privateChannel}`,
      `/api/messages/${archived}`,
      `/api/messages/${doomed}`,
      `/api/channels/${privateChannel}/members`,
      `/api/channels/${privateChannel}/join-requests`,
      "/api/moderation/users",
      "/api/moderation/reports",
      "/api/access/pending",
      "/api/users/me/blocks",
      "/api/search?q=a&limit=100",
      "/api/search?q=cans",
    ];
    const snapshot = async (node: LoamApp): Promise<Record<string, unknown>> => {
      const seen: Record<string, unknown> = {};
      for (const [name, person] of Object.entries(people)) {
        for (const url of reads) {
          const response = await send(node, "GET", url, person.cookie);
          let body: unknown = response.body;
          try {
            body = stable(response.json());
          } catch {
            // Not JSON: compare the text.
          }
          seen[`${name} GET ${url}`] = { status: response.statusCode, body };
        }
      }
      return seen;
    };

    const before = await snapshot(app);
    expect(Object.entries(before).filter(([, answer]) => (answer as { status: number }).status === 429)).toEqual([]);
    // The reads above really cover content: a snapshot of refusals would compare equal for the wrong reason.
    expect((before[`alice GET /api/messages/${publicChannel}`] as { status: number }).status).toBe(200);
    expect(JSON.stringify(before[`bob GET /api/dms/${alice.userId}`])).toContain("can you cover tonight?");
    expect(JSON.stringify(before["moderator GET /api/moderation/reports"])).toContain("twice today");

    const restarted = await reopenApp(app, dataDir);
    const after = await snapshot(restarted);

    const differing = Object.keys(before).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    expect(differing.map((key) => `${key}\n  before: ${JSON.stringify(before[key]).slice(0, 400)}\n  after:  ${JSON.stringify(after[key]).slice(0, 400)}`)).toEqual([]);
  });
});
