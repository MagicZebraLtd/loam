import { afterEach, describe, expect, it } from "vitest";

import { clearDrafts, clearDraftsForChannel, readDraft, readSendAttempt, saveDraft, saveSendAttempt } from "./drafts";

describe("clearDraftsForChannel", () => {
  afterEach(clearDrafts);

  it("forgets the channel's draft and send attempt and those of its threads, and keeps everything else", () => {
    const attempt = (content: string) => ({ content, clientMessageId: "a".repeat(22) });
    for (const key of ["channel:secret", "thread:post.1", "thread:post.2", "channel:general", "thread:post.9", "dm:user.b"]) {
      saveDraft(key, `typed in ${key}`);
      saveSendAttempt(key, attempt(key));
    }

    clearDraftsForChannel("secret", ["post.1", "post.2"]);

    for (const key of ["channel:secret", "thread:post.1", "thread:post.2"]) {
      expect(readDraft(key)).toBe("");
      expect(readSendAttempt(key)).toBeUndefined();
    }
    for (const key of ["channel:general", "thread:post.9", "dm:user.b"]) {
      expect(readDraft(key)).toBe(`typed in ${key}`);
      expect(readSendAttempt(key)).toEqual(attempt(key));
    }
  });
});
