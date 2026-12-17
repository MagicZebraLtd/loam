import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { LoamApp } from "./app.js";
import type { ClientMessageIds } from "./client-message-ids.js";
import {
  assistantRevision,
  cleanups,
  type InjectResponse,
  makeApp,
  newSession,
  startMockOllama,
  teardownApps,
} from "./test-support/app-harness.js";

// Every record of recent sends the node makes, so a test can look inside the one an Emergency Reset must clear.
const records = vi.hoisted(() => [] as ClientMessageIds[]);
vi.mock("./client-message-ids.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./client-message-ids.js")>();
  return {
    ...original,
    createClientMessageIds: (...args: Parameters<typeof original.createClientMessageIds>) => {
      const record = original.createClientMessageIds(...args);
      records.push(record);
      return record;
    },
  };
});

afterEach(async () => {
  records.length = 0;
  await teardownApps();
});

const CLIENT_ID = "retry-id-0123456789AB";

function post(app: LoamApp, cookie: string, payload: Record<string, unknown>): Promise<InjectResponse> {
  return app.server.inject({ method: "POST", url: "/api/messages", headers: { cookie }, payload });
}

/** Open a socket as `cookie` and collect every event it receives. */
async function watchSocket(app: LoamApp, cookie: string): Promise<{ type?: string; message?: { id?: string; body?: string } }[]> {
  const baseUrl = await app.server.listen({ port: 0, host: "127.0.0.1" });
  const events: { type?: string; message?: { id?: string; body?: string } }[] = [];
  const socket = new (WebSocket as unknown as new (url: string, opts: unknown) => WebSocket)(`${baseUrl.replace("http", "ws")}/ws`, {
    headers: { cookie },
  });
  cleanups.push(() => socket.close());
  socket.addEventListener("message", (event) => {
    events.push(JSON.parse(String((event as MessageEvent).data)) as (typeof events)[number]);
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("websocket failed to connect")));
  });
  return events;
}

/** Post a fence message and wait until the socket has it, so every event sent before it has landed too. */
async function fence(app: LoamApp, cookie: string, events: { type?: string; message?: { body?: string } }[]): Promise<void> {
  expect((await post(app, cookie, { type: "channelPost", channelId: "general", body: "fence" })).statusCode).toBe(201);
  await vi.waitFor(() => expect(events.some((event) => event.type === "messageCreated" && event.message?.body === "fence")).toBe(true));
}

describe("a send retried with the same clientMessageId", () => {
  it("answers a repeated channel post with the first message: one message, one broadcast, status 200", async () => {
    const app = await makeApp();
    const alice = await newSession(app);
    const events = await watchSocket(app, alice.cookie);

    const first = await post(app, alice.cookie, { type: "channelPost", channelId: "general", body: "hello", clientMessageId: CLIENT_ID });
    expect(first.statusCode).toBe(201);
    const created = (first.json() as { message: { id: string } }).message;
    const again = await post(app, alice.cookie, { type: "channelPost", channelId: "general", body: "hello", clientMessageId: CLIENT_ID });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());

    await fence(app, alice.cookie, events);
    expect(app.store.loadMessages().filter((message) => "body" in message && message.body === "hello")).toHaveLength(1);
    expect(events.filter((event) => event.type === "messageCreated" && event.message?.id === created.id)).toHaveLength(1);
  });

  it("answers a repeated reply and a repeated DM with the first message", async () => {
    const app = await makeApp();
    const alice = await newSession(app);
    const bob = await newSession(app);
    const parent = (await post(app, alice.cookie, { type: "channelPost", channelId: "general", body: "parent" })).json() as {
      message: { id: string };
    };
    const reply = { type: "channelReply", channelId: "general", parentMessageId: parent.message.id, body: "a reply", clientMessageId: CLIENT_ID };
    const dm = { type: "dm", recipientUserId: bob.userId, body: "a dm", clientMessageId: "dm-retry-0123456789AB" };

    for (const payload of [reply, dm]) {
      const first = await post(app, alice.cookie, payload);
      expect(first.statusCode).toBe(201);
      const again = await post(app, alice.cookie, payload);
      expect(again.statusCode).toBe(200);
      expect((again.json() as { message: { id: string } }).message.id).toBe((first.json() as { message: { id: string } }).message.id);
      expect(app.store.loadMessages().filter((message) => "body" in message && message.body === payload.body)).toHaveLength(1);
    }
  });

  it("answers a retried message with pictures with the message, not an attachment error", async () => {
    const app = await makeApp();
    const alice = await newSession(app);
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const upload = await app.server.inject({
      method: "POST",
      url: "/api/attachments",
      headers: { cookie: alice.cookie },
      payload: { mimeType: "image/png", data: tinyPng, width: 1, height: 1 },
    });
    expect(upload.statusCode).toBe(201);
    const payload = { type: "channelPost", channelId: "general", body: "a picture", attachments: [upload.json()], clientMessageId: CLIENT_ID };

    const first = await post(app, alice.cookie, payload);
    expect(first.statusCode).toBe(201);
    const again = await post(app, alice.cookie, payload);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
  });

  it("keeps two authors' identical ids apart", async () => {
    const app = await makeApp();
    const alice = await newSession(app);
    const bob = await newSession(app);
    const payload = { type: "channelPost", channelId: "general", body: "same words", clientMessageId: CLIENT_ID };

    expect((await post(app, alice.cookie, payload)).statusCode).toBe(201);
    const fromBob = await post(app, bob.cookie, payload);
    expect(fromBob.statusCode).toBe(201);
    expect((fromBob.json() as { message: { authorId: string } }).message.authorId).toBe(bob.userId);
    expect(app.store.loadMessages().filter((message) => "body" in message && message.body === "same words")).toHaveLength(2);
  });

  it("does not remember a refused create: its retry runs as a new request", async () => {
    const app = await makeApp();
    const alice = await newSession(app);

    const refused = await post(app, alice.cookie, { type: "channelPost", channelId: "no-such-channel", body: "lost", clientMessageId: CLIENT_ID });
    expect(refused.statusCode).toBe(400);
    const retried = await post(app, alice.cookie, { type: "channelPost", channelId: "general", body: "found", clientMessageId: CLIENT_ID });
    expect(retried.statusCode).toBe(201);
    expect((retried.json() as { message: { body: string } }).message.body).toBe("found");
  });

  it("creates a new message once the ten-minute window has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const app = await makeApp();
    const alice = await newSession(app);
    const payload = { type: "channelPost", channelId: "general", body: "later", clientMessageId: CLIENT_ID };

    expect((await post(app, alice.cookie, payload)).statusCode).toBe(201);
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    expect((await post(app, alice.cookie, payload)).statusCode).toBe(201);
    expect(app.store.loadMessages().filter((message) => "body" in message && message.body === "later")).toHaveLength(2);
  });

  it("treats a retry as an ordinary send when the message has since been deleted, or its author can no longer see it", async () => {
    const app = await makeApp();
    const alice = await newSession(app);
    const bob = await newSession(app);
    const payload = { type: "channelPost", channelId: "general", body: "gone soon", clientMessageId: CLIENT_ID };
    const created = (await post(app, alice.cookie, payload)).json() as { message: { id: string } };
    expect((await app.server.inject({ method: "DELETE", url: `/api/messages/${created.message.id}`, headers: { cookie: alice.cookie } })).statusCode).toBe(200);
    // Nothing to hand back, so it posts again (under a new message id) rather than leave a draft that can
    // never be sent; the repeat after that is answered with the new message.
    const again = await post(app, alice.cookie, payload);
    expect(again.statusCode).toBe(201);
    const reposted = (again.json() as { message: { id: string } }).message.id;
    expect(reposted).not.toBe(created.message.id);
    const repeat = await post(app, alice.cookie, payload);
    expect(repeat.statusCode).toBe(200);
    expect((repeat.json() as { message: { id: string } }).message.id).toBe(reposted);
    expect(app.store.loadMessages().filter((message) => "body" in message && message.body === "gone soon")).toHaveLength(1);

    // A member removed from a private channel since is not handed the message: the retry is refused the way
    // any post to a channel they are not in is.
    const channel = (
      await app.server.inject({ method: "POST", url: "/api/channels", headers: { cookie: alice.cookie }, payload: { name: "Inner", visibility: "private" } })
    ).json() as { id: string };
    expect(
      (await app.server.inject({ method: "POST", url: `/api/channels/${channel.id}/members`, headers: { cookie: alice.cookie }, payload: { userId: bob.userId } }))
        .statusCode,
    ).toBe(200);
    const privatePost = { type: "channelPost", channelId: channel.id, body: "inside", clientMessageId: CLIENT_ID };
    expect((await post(app, bob.cookie, privatePost)).statusCode).toBe(201);
    expect(
      (await app.server.inject({ method: "DELETE", url: `/api/channels/${channel.id}/members/${bob.userId}`, headers: { cookie: alice.cookie } })).statusCode,
    ).toBe(200);
    const outside = await post(app, bob.cookie, privatePost);
    expect(outside.statusCode).toBe(400);
    expect(JSON.stringify(outside.json())).not.toContain("inside");
    expect(app.store.loadMessages().filter((message) => "body" in message && message.body === "inside")).toHaveLength(1);
  });

  it("does not start a second assistant reply, even while the first is still streaming", async () => {
    const ollama = startMockOllama(["one", " two", " three"], { delayMs: 60 });
    cleanups.push(ollama.close);
    const app = await makeApp({ llm: { ollama: { enabled: true, baseUrl: await ollama.url } } });
    const alice = await newSession(app);
    const botId = "llm.ollama.gemma4";
    const payload = {
      type: "dm",
      recipientUserId: botId,
      body: "hello bot",
      assistantDestinationRevision: await assistantRevision(app),
      clientMessageId: CLIENT_ID,
    };

    expect((await post(app, alice.cookie, payload)).statusCode).toBe(201);
    // Without the record this would be refused as busy (429), or start a second reply once the first ended.
    expect((await post(app, alice.cookie, payload)).statusCode).toBe(200);
    await vi.waitFor(() => {
      const replies = app.store.loadMessages().filter((message) => message.authorId === botId);
      expect(replies).toHaveLength(1);
      expect(replies[0]?.meta?.streaming).toBe(false);
    });
    expect((await post(app, alice.cookie, payload)).statusCode).toBe(200);
    expect(ollama.requests).toHaveLength(1);
    expect(app.store.loadMessages().filter((message) => "body" in message && message.body === "hello bot")).toHaveLength(1);
  });

  it("is forgotten by an Emergency Reset", async () => {
    const app = await makeApp({ killSwitch: { enabled: true } });
    const admin = await newSession(app);
    expect((await post(app, admin.cookie, { type: "channelPost", channelId: "general", body: "before", clientMessageId: CLIENT_ID })).statusCode).toBe(201);
    const record = records.at(-1);
    expect(record?.lookup(admin.userId, CLIENT_ID)).toBeDefined();

    const reset = await app.server.inject({ method: "POST", url: "/api/admin/kill-switch", headers: { cookie: admin.cookie }, payload: { confirm: "wipe" } });
    expect(reset.statusCode).toBe(200);
    expect(record?.lookup(admin.userId, CLIENT_ID)).toBeUndefined();
  });

  it("puts the id in no stored, answered or broadcast record", async () => {
    const { app, dataDir } = await makeApp();
    const alice = await newSession(app);
    const bob = await newSession(app);
    const events = await watchSocket(app, alice.cookie);
    const ids = ["leak-check-post-000001", "leak-check-reply-00001", "leak-check-dm-00000001"];

    const created = await post(app, alice.cookie, { type: "channelPost", channelId: "general", body: "post", clientMessageId: ids[0] });
    const parentId = (created.json() as { message: { id: string } }).message.id;
    const replied = await post(app, alice.cookie, { type: "channelReply", channelId: "general", parentMessageId: parentId, body: "reply", clientMessageId: ids[1] });
    const sent = await post(app, alice.cookie, { type: "dm", recipientUserId: bob.userId, body: "dm", clientMessageId: ids[2] });
    const replayed = await post(app, alice.cookie, { type: "channelPost", channelId: "general", body: "post", clientMessageId: ids[0] });
    await fence(app, alice.cookie, events);

    const seen = [created.body, replied.body, sent.body, replayed.body, JSON.stringify(events), JSON.stringify(app.store.loadMessages())];
    for (const text of seen) {
      expect(text).not.toContain("clientMessageId");
      for (const id of ids) {
        expect(text).not.toContain(id);
      }
    }

    await app.close();
    for (const name of readdirSync(dataDir).filter((file) => file.startsWith("loam.db"))) {
      const bytes = readFileSync(join(dataDir, name)).toString("latin1");
      expect(bytes).not.toContain("clientMessageId");
      for (const id of ids) {
        expect(bytes).not.toContain(id);
      }
    }
  });
});

describe("a reaction that says which way its sender wants it", () => {
  const reactionsOn = (app: LoamApp, targetId: string) =>
    app.store.loadMessages().filter((message) => message.type === "reaction" && message.targetMessageId === targetId);

  async function seededPost(): Promise<{ app: LoamApp; alice: { cookie: string }; postId: string; events: Awaited<ReturnType<typeof watchSocket>> }> {
    const app = await makeApp();
    const alice = await newSession(app);
    const events = await watchSocket(app, alice.cookie);
    const created = await post(app, alice.cookie, { type: "channelPost", channelId: "general", body: "react to me" });
    return { app, alice, postId: (created.json() as { message: { id: string } }).message.id, events };
  }

  it("keeps a reaction whose add is retried after a lost answer: one reaction, one broadcast", async () => {
    const { app, alice, postId, events } = await seededPost();
    const add = { type: "reaction", targetMessageId: postId, reaction: "👍", on: true };

    const first = await post(app, alice.cookie, add);
    expect(first.statusCode).toBe(201);
    const reaction = (first.json() as { message: { id: string } }).message;
    // The answer never arrived, so the person taps again.
    const again = await post(app, alice.cookie, add);
    expect(again.statusCode).toBe(200);
    expect((again.json() as { message: { id: string } }).message.id).toBe(reaction.id);

    await fence(app, alice.cookie, events);
    expect(reactionsOn(app, postId).map((message) => message.id)).toEqual([reaction.id]);
    expect(events.filter((event) => event.message?.id === reaction.id).map((event) => event.type)).toEqual(["messageCreated"]);
  });

  it("leaves a reaction removed when its removal is retried: nothing comes back, one broadcast", async () => {
    const { app, alice, postId, events } = await seededPost();
    const reaction = ((await post(app, alice.cookie, { type: "reaction", targetMessageId: postId, reaction: "👍", on: true })).json() as { message: { id: string } })
      .message;
    const remove = { type: "reaction", targetMessageId: postId, reaction: "👍", on: false };

    const first = await post(app, alice.cookie, remove);
    expect(first.statusCode).toBe(200);
    expect((first.json() as { deletedMessageId?: string }).deletedMessageId).toBe(reaction.id);
    const again = await post(app, alice.cookie, remove);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ unchanged: true });

    await fence(app, alice.cookie, events);
    expect(reactionsOn(app, postId)).toEqual([]);
    expect(events.filter((event) => event.type === "messageDeleted")).toHaveLength(1);
  });

  it("stores nothing for a removal of a reaction that was never there", async () => {
    const { app, alice, postId } = await seededPost();
    const response = await post(app, alice.cookie, { type: "reaction", targetMessageId: postId, reaction: "🎉", on: false });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ unchanged: true });
    expect(reactionsOn(app, postId)).toEqual([]);
  });

  it("still flips for a client that doesn't say (one from before 0.8.1)", async () => {
    const { app, alice, postId } = await seededPost();
    const tap = { type: "reaction", targetMessageId: postId, reaction: "👍" };

    expect((await post(app, alice.cookie, tap)).statusCode).toBe(201);
    expect(reactionsOn(app, postId)).toHaveLength(1);
    const second = await post(app, alice.cookie, tap);
    expect((second.json() as { deletedMessageId?: string }).deletedMessageId).toBeDefined();
    expect(reactionsOn(app, postId)).toEqual([]);
  });

  it("answers a target the sender can't see the same way whatever it asks for", async () => {
    const app = await makeApp();
    const alice = await newSession(app);
    const bob = await newSession(app);
    const carol = await newSession(app);
    const dm = await post(app, alice.cookie, { type: "dm", recipientUserId: bob.userId, body: "between us" });
    const dmId = (dm.json() as { message: { id: string } }).message.id;

    for (const on of [true, false]) {
      const response = await post(app, carol.cookie, { type: "reaction", targetMessageId: dmId, reaction: "👍", on });
      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("Target message does not exist");
    }
  });
});
