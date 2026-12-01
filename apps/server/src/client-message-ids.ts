// The messages each person's sends recently created, by the sender's own `clientMessageId`. A send whose
// answer was lost on a weak link is retried with the same id, and `POST /api/messages` answers with the
// message the first attempt made instead of posting it twice (or refusing the retry's spent upload ids).
//
// In memory only, for a short window, and bounded. An entry ties a person to a message, so the kill switch
// clears every one (kill-switch.ts).

/** How long a send can be answered from memory. */
export const CLIENT_MESSAGE_ID_TTL_MS = 10 * 60_000;
/** Entries kept in all; past this the oldest goes first. */
export const MAX_CLIENT_MESSAGE_IDS = 5_000;
/** Entries kept per author; past this that author's oldest goes first. */
export const MAX_CLIENT_MESSAGE_IDS_PER_AUTHOR = 64;

export type ClientMessageIds = {
  /** The message id remembered for this author's `clientMessageId`, while it is live. */
  lookup(authorId: string, clientMessageId: string): string | undefined;
  /** Remember that this author's `clientMessageId` created `messageId`. */
  remember(authorId: string, clientMessageId: string, messageId: string): void;
  /** Forget every entry. */
  clear(): void;
};

/** A record of recent creates, with `now` passed in so tests can move the clock. */
export function createClientMessageIds(now: () => number = () => Date.now()): ClientMessageIds {
  // Insertion order is age order: an entry is only ever added at the end, so the first is the oldest.
  // The key is JSON of the pair, so no author id and client id can join into another pair's key.
  const entries = new Map<string, { authorId: string; messageId: string; expiresAt: number }>();
  const perAuthor = new Map<string, number>();

  function drop(key: string): void {
    const entry = entries.get(key);
    if (!entry) {
      return;
    }
    entries.delete(key);
    const left = (perAuthor.get(entry.authorId) ?? 1) - 1;
    if (left > 0) {
      perAuthor.set(entry.authorId, left);
    } else {
      perAuthor.delete(entry.authorId);
    }
  }

  /** Drop expired entries from the front; every entry lives the same time, so they expire in order. */
  function prune(): void {
    const time = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt > time) {
        return;
      }
      drop(key);
    }
  }

  return {
    lookup(authorId, clientMessageId) {
      prune();
      const key = JSON.stringify([authorId, clientMessageId]);
      const entry = entries.get(key);
      if (!entry) {
        return undefined;
      }
      // The host's clock can be set back (a Pi has no battery clock), and an entry added after that expires
      // before the ones in front of it, where the prune above stops. So the entry's own time decides.
      if (entry.expiresAt <= now()) {
        drop(key);
        return undefined;
      }
      return entry.messageId;
    },
    remember(authorId, clientMessageId, messageId) {
      prune();
      const key = JSON.stringify([authorId, clientMessageId]);
      drop(key);
      if ((perAuthor.get(authorId) ?? 0) >= MAX_CLIENT_MESSAGE_IDS_PER_AUTHOR) {
        for (const [candidate, entry] of entries) {
          if (entry.authorId === authorId) {
            drop(candidate);
            break;
          }
        }
      }
      if (entries.size >= MAX_CLIENT_MESSAGE_IDS) {
        const oldest = entries.keys().next();
        if (!oldest.done) {
          drop(oldest.value);
        }
      }
      entries.set(key, { authorId, messageId, expiresAt: now() + CLIENT_MESSAGE_ID_TTL_MS });
      perAuthor.set(authorId, (perAuthor.get(authorId) ?? 0) + 1);
    },
    clear() {
      entries.clear();
      perAuthor.clear();
    },
  };
}
