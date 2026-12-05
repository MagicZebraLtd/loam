import type { Channel, Message } from "@loam/schema";

import { putRecord } from "./local-store";

/**
 * The client side of message retention (docs/07). The node's reaper deletes expired messages and tells the
 * sockets that are connected at that moment; a device that was away keeps its copies. So the client applies
 * the same rule to what it holds: the node TTL it was told (`NetworkConfig.messageTtlMs`, remembered in the
 * local store so an offline start can prune too) and each channel's own shorter `messageTtlMs`.
 */

/**
 * How often the client drops held messages (and open search results) that have passed the node's retention,
 * besides at start and whenever the TTL or a channel changes. The node's own reaper runs every 30 s.
 */
export const RETENTION_PRUNE_INTERVAL_MS = 60_000;

/** The `sync` store record that remembers the node's retention for an offline start. */
export const RETENTION_RECORD_ID = "retention";

/**
 * What {@link RETENTION_RECORD_ID} holds: the node TTL last reported, or none (messages are kept), and how far
 * the node's clock was from this device's when it last said (see {@link noteNodeClock}).
 */
export type RetentionRecord = { id: typeof RETENTION_RECORD_ID; messageTtlMs?: number; nodeClockLeadMs?: number };

/**
 * The node's clock minus this device's, from the node's last stamped answer. Every `createdAt` is the node's
 * stamp, and a host's clock is often wrong off-grid (a Raspberry Pi has no battery clock), so retention is
 * judged by the node's clock: by this device's, a host two hours behind made every new message look two
 * hours old, and a one-hour retention removed it from the screen the moment it arrived.
 */
let nodeClockLeadMs: number | undefined;

/**
 * Whether {@link nodeClockLeadMs} came from an answer in this page load, not from an earlier visit's record.
 * Only then is the estimate good enough to stand alone: see {@link expiredMessageIds}.
 */
let nodeClockFromAnswer = false;

/** The latest device time the report has been checked at (see {@link nodeClockReported}). */
let latestDeviceNow = 0;

/** How far this device's clock may step back before the reported lead is no longer trusted. */
const DEVICE_CLOCK_STEP_BACK_MS = 60_000;

/** A lead worth keeping: a whole number of milliseconds. */
function usableLead(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Record the node's clock from an answer it stamped (`serverTime` on `/api/config`).
 * The answer's travel time is in the result, which is seconds against retentions of minutes and more. An
 * answer with no stamp (an older node) changes nothing.
 */
export function noteNodeClock(serverTime: number | undefined, deviceNow = Date.now()): void {
  if (typeof serverTime === "number" && Number.isSafeInteger(serverTime) && serverTime > 0) {
    nodeClockLeadMs = serverTime - deviceNow;
    nodeClockFromAnswer = true;
    latestDeviceNow = deviceNow;
  }
}

/**
 * Whether the node has reported its clock in this page load (a lead restored from an earlier visit is not),
 * and this device's clock has not gone back since. The lead is measured against this device's clock, so one
 * set back (by hand, or a late time sync) by more than a minute takes the estimate back with it, and an
 * offline device would keep what has expired: the report stops counting until the node's next one, so
 * {@link expiredMessageIds} catches up to the newest stamp held again. Cheap, as it runs on every prune.
 */
export function nodeClockReported(deviceNow = Date.now()): boolean {
  if (!nodeClockFromAnswer) {
    return false;
  }
  if (deviceNow < latestDeviceNow - DEVICE_CLOCK_STEP_BACK_MS) {
    nodeClockFromAnswer = false;
    return false;
  }
  latestDeviceNow = Math.max(latestDeviceNow, deviceNow);
  return true;
}

/**
 * The time by the node's clock, as near as this device knows it: its own clock moved by the node's last
 * reported lead, or its own clock alone before the node has said (an older node, or an offline start with
 * nothing remembered).
 */
export function nodeNow(deviceNow = Date.now()): number {
  return deviceNow + (nodeClockLeadMs ?? 0);
}

/**
 * Use the lead remembered from an earlier visit until the node answers, for an offline start, but only one
 * that says the node is behind this device. A remembered lead is as old as the last visit: if this device's
 * clock was wrong then and has been set right since, a lead that put the node ahead would expire messages
 * early, from the screen and from the local copy. One that puts the node behind can only keep a message
 * longer, as a slow device clock always could. The node's next answer replaces either.
 */
export function restoreNodeClock(records: readonly { id: string }[]): void {
  if (nodeClockLeadMs !== undefined) {
    return;
  }
  const record = records.find((entry) => entry.id === RETENTION_RECORD_ID) as Partial<RetentionRecord> | undefined;
  const remembered = usableLead(record?.nodeClockLeadMs);
  nodeClockLeadMs = remembered !== undefined && remembered < 0 ? remembered : undefined;
}

/** Forget the node's clock, so one test's node can't set the next one's time. */
export function forgetNodeClockForTests(): void {
  nodeClockLeadMs = undefined;
  nodeClockFromAnswer = false;
  latestDeviceNow = 0;
}

/**
 * How long a message still marked as streaming is spared. The node finishes or finalizes a stream well within
 * this (an on-device reply times out after 5 minutes, and a crash's placeholder is finalized at boot), so an
 * older one is a snapshot from before this device lost touch, and retention applies to it like any other.
 */
export const STREAMING_SPARE_MS = 15 * 60_000;

/** A positive, finite TTL, or undefined (zero, negative, NaN and null all mean "no retention"). */
function usableTtl(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The node TTL remembered in the local store's `sync` records, if any. */
export function cachedRetentionTtl(records: readonly { id: string }[]): number | undefined {
  const record = records.find((entry) => entry.id === RETENTION_RECORD_ID) as Partial<RetentionRecord> | undefined;
  return usableTtl(record?.messageTtlMs);
}

/**
 * Remember the node TTL and the node's clock lead for the next (possibly offline) start; best effort, like the
 * other `sync` records.
 */
export async function persistRetentionTtl(messageTtlMs: number | undefined): Promise<void> {
  const ttl = usableTtl(messageTtlMs);
  const record: RetentionRecord = {
    id: RETENTION_RECORD_ID,
    ...(ttl !== undefined ? { messageTtlMs: ttl } : {}),
    ...(nodeClockLeadMs !== undefined ? { nodeClockLeadMs } : {}),
  };
  await putRecord("sync", record).catch(() => undefined);
}

/**
 * The TTL that applies to a message, the server's rule (`reapExpiredMessages`): a channel's own TTL may only
 * shorten the node's, with the node TTL off it stands alone; DMs and reactions follow the node TTL.
 */
export function retentionTtlFor(
  message: Message,
  channelsById: ReadonlyMap<string, Channel>,
  nodeTtlMs: number | undefined,
): number | undefined {
  const nodeTtl = usableTtl(nodeTtlMs);
  const channelTtl =
    message.type === "channelPost" || message.type === "channelReply"
      ? usableTtl(channelsById.get(message.channelId)?.messageTtlMs)
      : undefined;
  return channelTtl !== undefined && nodeTtl !== undefined ? Math.min(channelTtl, nodeTtl) : (channelTtl ?? nodeTtl);
}

/**
 * The ids of held messages past their retention, with what the node deletes alongside them: the replies under
 * an expired post and the reactions on any expired message. A reply still streaming is spared, as on the node,
 * for up to {@link STREAMING_SPARE_MS}.
 *
 * Callers pass {@link nodeNow} as `clockNow`: the node's clock as this device estimates it, and
 * {@link nodeClockReported} as `nodeClockKnown`. When the node has reported its clock in this page load, `now`
 * is `clockNow` alone. Otherwise `now` is the later of `clockNow` and the newest `createdAt` held (a node
 * stamp), which catches a slow estimate up to the last message this device saw: before the node has reported
 * its clock (an older node, or an offline start) the estimate is this device's own clock or a lead as old as
 * the last visit, and a slow one can keep a message past the node's TTL by up to how slow it runs, while a
 * fast one prunes early. The catch-up is left out once the clock is known because one message stamped ahead
 * (a host clock set back since, or a synced post from a node that runs fast) would make every newer message
 * look older than the TTL and remove it as it arrived.
 */
export function expiredMessageIds(
  messages: readonly Message[],
  channels: readonly Channel[],
  nodeTtlMs: number | undefined,
  clockNow: number,
  nodeClockKnown = false,
): Set<string> {
  const expired = new Set<string>();
  const channelsById = new Map(channels.map((channel) => [channel.id, channel]));
  let now = clockNow;
  if (!nodeClockKnown) {
    for (const message of messages) {
      now = Math.max(now, message.createdAt);
    }
  }

  const sparedStream = (message: Message): boolean =>
    message.meta?.streaming === true && message.createdAt >= now - STREAMING_SPARE_MS;
  for (const message of messages) {
    if (sparedStream(message)) {
      continue;
    }
    const ttl = retentionTtlFor(message, channelsById, nodeTtlMs);
    if (ttl !== undefined && message.createdAt < now - ttl) {
      expired.add(message.id);
    }
  }
  if (!expired.size) {
    return expired;
  }

  // Cascade like the node's delete: replies under an expired post (to any depth an older build wrote), then
  // reactions on anything expired.
  let grew = true;
  while (grew) {
    grew = false;
    for (const message of messages) {
      if (
        message.type === "channelReply" &&
        !sparedStream(message) &&
        expired.has(message.parentMessageId) &&
        !expired.has(message.id)
      ) {
        expired.add(message.id);
        grew = true;
      }
    }
  }
  for (const message of messages) {
    if (message.type === "reaction" && expired.has(message.targetMessageId)) {
      expired.add(message.id);
    }
  }
  return expired;
}
