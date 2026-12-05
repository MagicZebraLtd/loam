import type { Channel, Message } from "@loam/schema";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { destroyDatabase, getAllRecords, resetLocalStoreForTests } from "./local-store";
import {
  cachedRetentionTtl,
  expiredMessageIds,
  forgetNodeClockForTests,
  nodeClockReported,
  nodeNow,
  noteNodeClock,
  persistRetentionTtl,
  restoreNodeClock,
  retentionTtlFor,
} from "./retention";

// Client-side retention (review 2026-11-07 F-030): a device that was away when the node's reaper ran must
// still drop what has expired, by the node TTL and each channel's own shorter one.

const HOUR = 3_600_000;
const NOW = 10 * HOUR;

const general: Channel = { id: "general", name: "general", createdAt: 0 } as Channel;
const quick: Channel = { id: "quick", name: "quick", createdAt: 0, messageTtlMs: 10 * 60_000 } as Channel;
const slow: Channel = { id: "slow", name: "slow", createdAt: 0, messageTtlMs: 5 * HOUR } as Channel;

function post(id: string, channelId: string, ageMs: number): Message {
  return { id, type: "channelPost", channelId, authorId: "user.a", body: id, createdAt: NOW - ageMs } as Message;
}

function reply(id: string, parentMessageId: string, ageMs: number): Message {
  return { id, type: "channelReply", channelId: "general", parentMessageId, authorId: "user.a", body: id, createdAt: NOW - ageMs } as Message;
}

function dm(id: string, ageMs: number): Message {
  return { id, type: "dm", recipientId: "user.b", authorId: "user.a", body: id, createdAt: NOW - ageMs } as Message;
}

function reaction(id: string, targetMessageId: string, ageMs: number): Message {
  return { id, type: "reaction", targetMessageId, emoji: "👍", authorId: "user.a", createdAt: NOW - ageMs } as Message;
}

describe("retentionTtlFor", () => {
  it("lets a channel TTL only shorten the node's, stand alone without one, and leaves DMs on the node's", () => {
    const channels = new Map([general, quick, slow].map((channel) => [channel.id, channel]));
    expect(retentionTtlFor(post("a", "general", 0), channels, HOUR)).toBe(HOUR);
    expect(retentionTtlFor(post("a", "quick", 0), channels, HOUR)).toBe(10 * 60_000);
    expect(retentionTtlFor(post("a", "slow", 0), channels, HOUR)).toBe(HOUR);
    expect(retentionTtlFor(post("a", "slow", 0), channels, undefined)).toBe(5 * HOUR);
    expect(retentionTtlFor(post("a", "general", 0), channels, undefined)).toBeUndefined();
    expect(retentionTtlFor(dm("d", 0), channels, HOUR)).toBe(HOUR);
    expect(retentionTtlFor(dm("d", 0), channels, 0)).toBeUndefined();
  });
});

describe("expiredMessageIds", () => {
  it("finds what is past its TTL, with the replies under an expired post and the reactions on it", () => {
    const messages = [
      post("old", "general", 2 * HOUR),
      reply("old.reply", "old", 10 * 60_000),
      reaction("old.like", "old", 60_000),
      post("fresh", "general", 30 * 60_000),
      post("quick.old", "quick", 20 * 60_000),
      dm("dm.old", 3 * HOUR),
      dm("dm.fresh", 60_000),
    ];
    expect(expiredMessageIds(messages, [general, quick], HOUR, NOW)).toEqual(
      new Set(["old", "old.reply", "old.like", "quick.old", "dm.old"]),
    );
  });

  it("keeps everything when the node keeps messages and no channel has a TTL", () => {
    expect(expiredMessageIds([post("old", "general", 100 * HOUR), dm("d", 100 * HOUR)], [general], undefined, NOW).size).toBe(0);
  });

  it("spares a reply still streaming", () => {
    const streaming = { ...dm("bot", 10 * 60_000), meta: { streaming: true } } as Message;
    expect(expiredMessageIds([streaming], [], 5 * 60_000, NOW).size).toBe(0);
  });

  it("lets a stream snapshot older than the spare window expire, with a TTL shorter than the window", () => {
    // Cached mid-stream, then this device lost touch: the node finished it long ago.
    const stale = { ...dm("stale", 2 * HOUR), meta: { streaming: true } } as Message;
    const fresh = { ...dm("fresh", 5 * 60_000), meta: { streaming: true } } as Message;
    expect(expiredMessageIds([stale, fresh], [], 60_000, NOW)).toEqual(new Set(["stale"]));
  });

  it("goes by the newest server stamp it holds when this device's clock is behind", () => {
    const messages = [post("old", "general", 2 * HOUR), post("latest", "general", 0)];
    // The device thinks it is three hours earlier than the node: the node's own stamp still dates "old".
    expect(expiredMessageIds(messages, [general], HOUR, NOW - 3 * HOUR)).toEqual(new Set(["old"]));
  });
});

describe("the node's clock", () => {
  beforeEach(forgetNodeClockForTests);
  afterEach(forgetNodeClockForTests);

  const deviceNow = 1_800_000_000_000;

  it("is this device's clock until the node reports its own", () => {
    expect(nodeNow(deviceNow)).toBe(deviceNow);
    noteNodeClock(undefined, deviceNow);
    noteNodeClock(Number.NaN, deviceNow);
    noteNodeClock(-5, deviceNow);
    expect(nodeNow(deviceNow)).toBe(deviceNow);
  });

  it("follows a host whose clock is behind, so a message it just stamped is not expired", () => {
    const hostNow = deviceNow - 2 * HOUR;
    noteNodeClock(hostNow, deviceNow);
    expect(nodeNow(deviceNow)).toBe(hostNow);
    // A minute later on both clocks.
    expect(nodeNow(deviceNow + 60_000)).toBe(hostNow + 60_000);

    const fresh = { id: "m1", type: "channelPost", channelId: "general", authorId: "user.a", body: "hi", createdAt: hostNow } as Message;
    const general = { id: "general", name: "general", visibility: "public", createdAt: 1 } as Channel;
    expect([...expiredMessageIds([fresh], [general], HOUR, deviceNow)]).toEqual(["m1"]);
    expect([...expiredMessageIds([fresh], [general], HOUR, nodeNow(deviceNow))]).toEqual([]);
  });

  it("goes by the node's reported clock alone, so a message stamped ahead can't expire the ones after it", () => {
    // Retention is an hour. The host's clock ran two hours fast and has been set right: "early" was stamped
    // before the correction, "fresh" a second ago. The node keeps both.
    const hostNow = deviceNow;
    const early = { id: "early", type: "channelPost", channelId: "general", authorId: "user.a", body: "a", createdAt: hostNow + 2 * HOUR - 60_000 } as Message;
    const fresh = { id: "fresh", type: "channelPost", channelId: "general", authorId: "user.a", body: "b", createdAt: hostNow - 1_000 } as Message;

    // With no clock reported, or only one restored from an earlier visit, the newest stamp still sets "now".
    expect(nodeClockReported()).toBe(false);
    expect([...expiredMessageIds([early, fresh], [], HOUR, nodeNow(deviceNow), nodeClockReported())]).toEqual(["fresh"]);
    restoreNodeClock([{ id: "retention", nodeClockLeadMs: -1 }]);
    expect(nodeClockReported()).toBe(false);
    expect([...expiredMessageIds([early, fresh], [], HOUR, nodeNow(deviceNow), nodeClockReported())]).toEqual(["fresh"]);

    // Once the node has reported its clock in this page load, that clock decides.
    noteNodeClock(hostNow, deviceNow);
    expect(nodeClockReported(deviceNow)).toBe(true);
    expect(expiredMessageIds([early, fresh], [], HOUR, nodeNow(deviceNow), nodeClockReported(deviceNow)).size).toBe(0);
    // And something really past the TTL by that clock still goes.
    const stale = { ...fresh, id: "stale", createdAt: hostNow - 2 * HOUR } as Message;
    expect([...expiredMessageIds([early, fresh, stale], [], HOUR, nodeNow(deviceNow), nodeClockReported(deviceNow))]).toEqual(["stale"]);

    forgetNodeClockForTests();
    expect(nodeClockReported()).toBe(false);
  });

  it("stops trusting the report when this device's clock goes back, until the node reports again", () => {
    // Retention is an hour; the newest message held was stamped a minute ago by the node.
    const newest = { id: "newest", type: "channelPost", channelId: "general", authorId: "user.a", body: "n", createdAt: deviceNow - 60_000 } as Message;
    const stale = { ...newest, id: "stale", createdAt: deviceNow - 90 * 60_000 } as Message;
    noteNodeClock(deviceNow, deviceNow);
    expect(nodeClockReported(deviceNow)).toBe(true);

    // A clock that only moves forward changes nothing.
    expect(nodeClockReported(deviceNow + 30_000)).toBe(true);
    expect(nodeClockReported(deviceNow + HOUR)).toBe(true);

    // Then the device clock is set two hours back. By the estimate alone "stale" is fresh again; the catch-up
    // to the newest stamp held still expires it.
    const setBack = deviceNow - HOUR;
    expect(nodeClockReported(setBack)).toBe(false);
    expect([...expiredMessageIds([newest, stale], [], HOUR, nodeNow(setBack), nodeClockReported(setBack))]).toEqual(["stale"]);

    // The node's next report is trusted again.
    noteNodeClock(deviceNow + HOUR, setBack);
    expect(nodeClockReported(setBack)).toBe(true);
    expect(nodeClockReported(setBack + 1_000)).toBe(true);
  });

  it("is remembered with the TTL for an offline start, and a fresh report wins over the remembered one", async () => {
    globalThis.indexedDB = new IDBFactory();
    resetLocalStoreForTests();
    try {
      noteNodeClock(deviceNow - 2 * HOUR, deviceNow);
      await persistRetentionTtl(HOUR);
      const records = await getAllRecords<{ id: string }>("sync");
      expect(cachedRetentionTtl(records)).toBe(HOUR);

      forgetNodeClockForTests();
      restoreNodeClock(records);
      expect(nodeNow(deviceNow)).toBe(deviceNow - 2 * HOUR);

      noteNodeClock(deviceNow + HOUR, deviceNow);
      restoreNodeClock(records);
      expect(nodeNow(deviceNow)).toBe(deviceNow + HOUR);

      // A remembered lead that puts the node ahead is not used: if this device's clock has been set right
      // since it was saved, it would expire messages early.
      await persistRetentionTtl(HOUR);
      const ahead = await getAllRecords<{ id: string }>("sync");
      forgetNodeClockForTests();
      restoreNodeClock(ahead);
      expect(nodeNow(deviceNow)).toBe(deviceNow);
    } finally {
      await destroyDatabase().catch(() => undefined);
      resetLocalStoreForTests();
    }
  });
});

describe("the remembered node TTL", () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    resetLocalStoreForTests();
    forgetNodeClockForTests();
  });

  afterEach(async () => {
    await destroyDatabase().catch(() => undefined);
    resetLocalStoreForTests();
  });

  it("round-trips through the local store, and a cleared TTL reads as none", async () => {
    await persistRetentionTtl(HOUR);
    expect(cachedRetentionTtl(await getAllRecords<{ id: string }>("sync"))).toBe(HOUR);
    await persistRetentionTtl(undefined);
    expect(cachedRetentionTtl(await getAllRecords<{ id: string }>("sync"))).toBeUndefined();
  });
});
