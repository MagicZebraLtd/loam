/**
 * What a person has typed but not sent, per conversation, so leaving for Settings or Search and coming back
 * finds it still in the box. Text only, held in this page's memory and never written to storage: a draft
 * names who the person is talking to and what about, so an Emergency Reset, a device wipe and an identity
 * change clear it with the rest of what the page holds (`clearDrafts`).
 */
const drafts = new Map<string, string>();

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

/** Forget every draft. */
export function clearDrafts(): void {
  drafts.clear();
}
