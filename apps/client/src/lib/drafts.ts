/**
 * What a person has typed but not sent, per conversation, so leaving for Settings or Search and coming back
 * finds it still in the box. Text only (and the id of a send that may not have arrived), held in this page's memory and never written to storage: a draft
 * names who the person is talking to and what about, so an Emergency Reset, a device wipe and an identity
 * change clear it with the rest of what the page holds (`clearDrafts`).
 */
const drafts = new Map<string, string>();

/**
 * One attempt at sending one piece of content: what it carried and the `clientMessageId` the node knows it
 * by. A send retried after its answer was lost carries the same id, so the node answers with the message
 * the first attempt made instead of posting it twice. Kept beside the draft text, so the id survives a trip
 * to Settings with the words it belongs to.
 */
export type SendAttempt = { content: string; clientMessageId: string };

const attempts = new Map<string, SendAttempt>();

/** The unsent text kept for `key` (a conversation or thread), or "" when there is none. */
export function readDraft(key: string): string {
  return drafts.get(key) ?? "";
}

/** Keep `text` as the unsent text for `key`; empty text forgets it. */
export function saveDraft(key: string, text: string): void {
  if (text) {
    drafts.set(key, text);
  } else {
    drafts.delete(key);
  }
}

/** The last unfinished send attempt kept for `key`, if any. */
export function readSendAttempt(key: string): SendAttempt | undefined {
  return attempts.get(key);
}

/** Keep `attempt` as the unfinished send for `key`; undefined forgets it. */
export function saveSendAttempt(key: string, attempt: SendAttempt | undefined): void {
  if (attempt) {
    attempts.set(key, attempt);
  } else {
    attempts.delete(key);
  }
}

/** End the unfinished send for `key` only when it is still the one `clientMessageId` names: a send that
 *  finishes late must not drop a newer attempt started meanwhile, or that one's retry would get a new id. */
export function endSendAttempt(key: string, clientMessageId: string): void {
  if (attempts.get(key)?.clientMessageId === clientMessageId) {
    attempts.delete(key);
  }
}

// Composers on screen, by draft key, told when a send from that key went through (`finishDraftSend`).
const sentListeners = new Map<string, Set<(sent: string) => void>>();

/** Hear about every send from `key` that went through; the returned function stops listening. */
export function onDraftSent(key: string, listener: (sent: string) => void): () => void {
  let listeners = sentListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    sentListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      sentListeners.delete(key);
    }
  };
}

/**
 * A send of `sent` from `key` went through. The kept draft is forgotten when it is still exactly that text,
 * and every composer on screen for `key` hears about it, so the person who left the conversation before
 * the answer came back doesn't find the sent words in the box with no attempt id to send them again under.
 * Text typed since is kept.
 */
export function finishDraftSend(key: string, sent: string): void {
  if (drafts.get(key) === sent) {
    drafts.delete(key);
  }
  for (const listener of [...(sentListeners.get(key) ?? [])]) {
    listener(sent);
  }
}

/** A fresh `clientMessageId`: 16 random bytes as 22 unpadded base64url characters (`getRandomValues` works on
 *  a plain-HTTP origin, where `crypto.subtle` does not). */
export function newClientMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The attempt to send `content` with: the previous one again when it carried the same content (a retry),
 *  otherwise a new one with a new id. */
export function sendAttemptFor(previous: SendAttempt | undefined, content: string): SendAttempt {
  return previous?.content === content ? previous : { content, clientMessageId: newClientMessageId() };
}

/**
 * Forget the draft and unfinished send kept for channel `channelId` (`channel:<id>`) and for each thread under
 * it (`thread:<parent post id>`, which doesn't name the channel, so the caller passes the posts it held there).
 * A channel the person can no longer see must not keep what they typed in it, in memory or back in the box
 * if they are added again.
 */
export function clearDraftsForChannel(channelId: string, threadParentIds: Iterable<string>): void {
  const keys = [`channel:${channelId}`];
  for (const parentId of threadParentIds) {
    keys.push(`thread:${parentId}`);
  }
  for (const key of keys) {
    drafts.delete(key);
    attempts.delete(key);
  }
}

/** Forget every draft and every unfinished send attempt. */
export function clearDrafts(): void {
  drafts.clear();
  attempts.clear();
}
