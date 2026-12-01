import type { VNode } from "preact";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MessageAttachment } from "@loam/schema";

import { clearDrafts } from "../lib/drafts";
import { MessageComposer } from "./MessageComposer";

// Rendered-component tests: mount real Preact components into jsdom and drive the composer's DOM.

const mounted: HTMLDivElement[] = [];

function mount(element: VNode): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  render(element, container);
  mounted.push(container);
  return container;
}

/** Let Preact flush its batched state update (it re-renders on a microtask, not synchronously). */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Set a textarea/input value the way Preact's controlled inputs expect, then fire an input event. */
function typeInto(field: HTMLTextAreaElement | HTMLInputElement, text: string): void {
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  clearDrafts();
  for (const container of mounted) {
    render(null, container);
    container.remove();
  }
  mounted.length = 0;
});

describe("MessageComposer", () => {
  it("keeps the send button disabled while the composer is empty", () => {
    const host = mount(<MessageComposer label="Message" onSend={async () => {}} placeholder="Say something" />);

    const send = host.querySelector("button[type='submit']") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
  });

  it("submits the trimmed body via onSend and clears the textarea", async () => {
    const onSend = vi.fn(async () => {});
    const host = mount(<MessageComposer label="Message" onSend={onSend} placeholder="Say something" />);

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    typeInto(textarea, "  hello world  ");
    await tick();

    const send = host.querySelector("button[type='submit']") as HTMLButtonElement;
    expect(send.disabled).toBe(false);

    const form = host.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("hello world", undefined, undefined, expect.any(String));
  });

  it("keeps what was typed while a send was still in flight (the next message, not the sent one)", async () => {
    let finish: () => void = () => {};
    const onSend = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const host = mount(<MessageComposer label="Message" onSend={onSend} placeholder="Say something" />);
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    typeInto(textarea, "first");
    await tick();
    (host.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick();
    expect(onSend).toHaveBeenCalledWith("first", undefined, undefined, expect.any(String));

    // A fast typist starts the next message before the server has answered.
    typeInto(textarea, "firstsecond");
    await tick();
    finish();
    await tick();
    expect(textarea.value).toBe("second");
  });

  it("shows the location toggle only when location sharing is allowed", async () => {
    const withoutLocation = mount(<MessageComposer label="Message" onSend={async () => {}} placeholder="Say something" />);
    expect(withoutLocation.querySelector(".composer-location-toggle")).toBeNull();

    const withLocation = mount(
      <MessageComposer allowLocationSharing label="Message" onSend={async () => {}} placeholder="Say something" />,
    );
    const toggle = withLocation.querySelector(".composer-location-toggle") as HTMLButtonElement;
    expect(toggle).not.toBeNull();

    // Toggling opens the coordinate/label form.
    expect(withLocation.querySelector(".composer-location-form")).toBeNull();
    toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await tick();
    expect(withLocation.querySelector(".composer-location-form")).not.toBeNull();
  });

  it("sends a location-only message when the toggle form has a label", async () => {
    const onSend = vi.fn(async () => {});
    const host = mount(
      <MessageComposer allowLocationSharing label="Message" onSend={onSend} placeholder="Say something" />,
    );

    (host.querySelector(".composer-location-toggle") as HTMLButtonElement).dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    await tick();

    const labelInput = host.querySelector(".composer-location-label") as HTMLInputElement;
    typeInto(labelInput, "north gate");
    await tick();

    const send = host.querySelector("button[type='submit']") as HTMLButtonElement;
    expect(send.disabled).toBe(false);

    (host.querySelector("form") as HTMLFormElement).dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await tick();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("", undefined, { label: "north gate" }, expect.any(String));
  });

  it("keeps the text and a ready attachment through a refused send and a spell disabled, then sends both", async () => {
    // A DM to the assistant refused because its destination changed: the composer is then held until the
    // member acknowledges an online service (docs/06), and what they wrote must still be there afterwards.
    const attachment = { id: "att_0123456789abcdef", mimeType: "image/png", width: 1, height: 1 } as MessageAttachment;
    const onSend = vi.fn<(body: string, attachments?: MessageAttachment[]) => Promise<void>>(async () => {
      throw new Error("refused");
    });
    const composer = (disabledReason?: string) => (
      <MessageComposer
        disabledReason={disabledReason}
        label="Message"
        onSend={onSend}
        onUploadAttachment={async () => attachment}
        placeholder="Say something"
      />
    );
    const host = mount(composer());
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "photo.png", { type: "image/png" })], configurable: true });
    input.dispatchEvent(new Event("input", { bubbles: true }));
    typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "my question");
    await tick();
    await tick();
    (host.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick();
    expect(onSend).toHaveBeenCalledWith("my question", [attachment], undefined, expect.any(String));

    render(composer("Read the notice above"), host);
    await tick();
    expect(host.querySelector("textarea")).toBeNull();
    render(composer(), host);
    await tick();

    expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("my question");
    expect(host.querySelector(".attachment-chip")?.textContent).toContain("photo.png");
    onSend.mockImplementation(async () => {});
    (host.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick();
    expect(onSend).toHaveBeenLastCalledWith("my question", [attachment], undefined, expect.any(String));
  });

  it("keeps a picture added while a send was in flight, and frees only the sent one's preview", async () => {
    let previews = 0;
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: vi.fn(() => `blob:preview-${(previews += 1)}`), revokeObjectURL: revoke });
    try {
      const first = { id: "att_0123456789abcdef", mimeType: "image/png", width: 1, height: 1 } as MessageAttachment;
      const second = { id: "att_fedcba9876543210", mimeType: "image/png", width: 1, height: 1 } as MessageAttachment;
      const uploads = [first, second];
      let finish: () => void = () => {};
      const onSend = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
      const host = mount(
        <MessageComposer label="Message" onSend={onSend} onUploadAttachment={async () => uploads.shift()!} placeholder="Say something" />,
      );
      const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      /** Pick one picture through the file field. */
      function pickPicture(name: string): void {
        Object.defineProperty(input, "files", { value: [new File(["x"], name, { type: "image/png" })], configurable: true });
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }

      pickPicture("first.png");
      await tick();
      await tick();
      (host.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await tick();
      expect(onSend).toHaveBeenCalledWith("", [first], undefined, expect.any(String));

      // A picture pasted or picked while the server has not answered yet belongs to the next message.
      pickPicture("second.png");
      await tick();
      await tick();
      finish();
      await tick();
      await tick();

      const chips = Array.from(host.querySelectorAll(".attachment-chip"));
      expect(chips.map((chip) => chip.querySelector(".attachment-chip-name")?.textContent)).toEqual(["second.png"]);
      expect(revoke.mock.calls).toEqual([["blob:preview-1"]]);
    } finally {
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("gives a draft brought back after a spell disabled its full height again", async () => {
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", { configurable: true, get: () => 80 });
    try {
      const composer = (disabledReason?: string) => (
        <MessageComposer disabledReason={disabledReason} label="Message" onSend={async () => {}} placeholder="Say something" />
      );
      const host = mount(composer());
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "line one\nline two\nline three");
      await tick();
      expect((host.querySelector("textarea") as HTMLTextAreaElement).style.height).toBe("80px");

      render(composer("You are timed out"), host);
      await tick();
      render(composer(), host);
      // Effects run after paint: Preact's frame timer schedules them and a second, zero-delay timer runs them.
      // On a stalled machine the frame timer and this wait come due together, so take one more turn.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
      expect(textarea.value).toBe("line one\nline two\nline three");
      expect(textarea.style.height).toBe("80px");
    } finally {
      delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  });

  describe("clientMessageId", () => {
    type OnSend = (body: string, attachments?: MessageAttachment[], location?: unknown, clientMessageId?: string) => Promise<void>;

    /** Submit the composer's form. */
    function submit(host: HTMLElement): void {
      (host.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    }

    /** The id the `call`th send carried (0-based). */
    function idOf(onSend: { mock: { calls: Parameters<OnSend>[] } }, call: number): string | undefined {
      return onSend.mock.calls[call]?.[3];
    }

    it("sends the same id when the same text is retried after a failure, and a new one once the text changes", async () => {
      const onSend = vi.fn<OnSend>(async () => {
        throw new Error("no answer");
      });
      const host = mount(<MessageComposer label="Message" onSend={onSend} placeholder="Say something" />);
      const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
      typeInto(textarea, "are you there?");
      await tick();
      submit(host);
      await tick();
      submit(host);
      await tick();
      expect(onSend).toHaveBeenCalledTimes(2);
      expect(idOf(onSend, 0)).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(idOf(onSend, 1)).toBe(idOf(onSend, 0));

      typeInto(textarea, "are you there now?");
      await tick();
      submit(host);
      await tick();
      expect(idOf(onSend, 2)).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(idOf(onSend, 2)).not.toBe(idOf(onSend, 0));
    });

    it("sends a new id when the same words are typed again after the text was edited", async () => {
      // A send that failed here may have arrived. If the person then clears the box and later types the same
      // words, that is a new message: repeating the old id would make the node hand back the earlier one.
      const onSend = vi.fn<OnSend>(async () => {
        throw new Error("no answer");
      });
      const host = mount(<MessageComposer draftKey="channel:general" label="Message" onSend={onSend} placeholder="Say something" />);
      const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
      typeInto(textarea, "on my way");
      await tick();
      submit(host);
      await tick();
      typeInto(textarea, "");
      await tick();
      typeInto(textarea, "on my way");
      await tick();
      submit(host);
      await tick();
      expect(onSend).toHaveBeenCalledTimes(2);
      expect(idOf(onSend, 1)).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(idOf(onSend, 1)).not.toBe(idOf(onSend, 0));
    });

    it("sends a new id with the next message after a success, even with the same words", async () => {
      const onSend = vi.fn<OnSend>(async () => {});
      const host = mount(<MessageComposer label="Message" onSend={onSend} placeholder="Say something" />);
      const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
      typeInto(textarea, "ok");
      await tick();
      submit(host);
      await tick();
      typeInto(textarea, "ok");
      await tick();
      submit(host);
      await tick();
      expect(onSend).toHaveBeenCalledTimes(2);
      expect(idOf(onSend, 1)).not.toBe(idOf(onSend, 0));
    });

    it("sends a new id when the attachments change before the retry", async () => {
      const first = { id: "att_0123456789abcdef", mimeType: "image/png", width: 1, height: 1 } as MessageAttachment;
      const second = { id: "att_fedcba9876543210", mimeType: "image/png", width: 1, height: 1 } as MessageAttachment;
      const uploads = [first, second];
      const onSend = vi.fn<OnSend>(async () => {
        throw new Error("no answer");
      });
      const host = mount(<MessageComposer label="Message" onSend={onSend} onUploadAttachment={async () => uploads.shift()!} placeholder="Say something" />);
      const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, "files", { value: [new File(["x"], "one.png", { type: "image/png" })], configurable: true });
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await tick();
      await tick();
      submit(host);
      await tick();
      Object.defineProperty(input, "files", { value: [new File(["x"], "two.png", { type: "image/png" })], configurable: true });
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await tick();
      await tick();
      submit(host);
      await tick();
      expect(onSend.mock.calls[1]?.[1]).toEqual([first, second]);
      expect(idOf(onSend, 1)).not.toBe(idOf(onSend, 0));
    });

    it("keeps the id with the draft when the composer is closed and opened again", async () => {
      const onSend = vi.fn<OnSend>(async () => {
        throw new Error("no answer");
      });
      const composer = () => <MessageComposer draftKey="channel:general" label="Message" onSend={onSend} placeholder="Say something" />;
      const host = mount(composer());
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "still here?");
      await tick();
      submit(host);
      await tick();

      // Off to Settings and back: a new composer for the same conversation.
      render(null, host);
      render(composer(), host);
      await tick();
      expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("still here?");
      submit(host);
      await tick();
      expect(onSend).toHaveBeenCalledTimes(2);
      expect(idOf(onSend, 1)).toBe(idOf(onSend, 0));

      // An Emergency Reset or identity change forgets it with the text.
      clearDrafts();
      render(null, host);
      render(composer(), host);
      await tick();
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "still here?");
      await tick();
      submit(host);
      await tick();
      expect(idOf(onSend, 2)).not.toBe(idOf(onSend, 0));
    });

    /** An onSend whose every call waits until the test settles it through `calls[n]`. */
    function deferredSend() {
      const calls: { resolve: () => void; reject: (error: Error) => void }[] = [];
      const onSend = vi.fn<OnSend>(() => new Promise<void>((resolve, reject) => calls.push({ resolve, reject })));
      return { calls, onSend };
    }

    it("doesn't bring back sent text when the person left before the send's answer came", async () => {
      const { calls, onSend } = deferredSend();
      const composer = () => <MessageComposer draftKey="channel:general" label="Message" onSend={onSend} placeholder="Say something" />;
      const host = mount(composer());
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "on my way");
      await tick();
      submit(host);
      await tick();

      // Off to Settings while the send is on its way; it lands there; back to the conversation.
      render(null, host);
      calls[0]!.resolve();
      await tick();
      render(composer(), host);
      await tick();
      expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
    });

    it("empties a reopened box that still shows the sent text when the send lands, and keeps one edited since", async () => {
      const { calls, onSend } = deferredSend();
      const composer = () => <MessageComposer draftKey="channel:general" label="Message" onSend={onSend} placeholder="Say something" />;
      const host = mount(composer());
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "on my way");
      await tick();
      submit(host);
      await tick();

      // Back before the answer: the reopened box shows the words; the send lands and empties it.
      render(null, host);
      render(composer(), host);
      await tick();
      expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("on my way");
      calls[0]!.resolve();
      await tick();
      expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");

      // A second send, left and reopened, then edited before it lands: the edit stays.
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "running late");
      await tick();
      submit(host);
      await tick();
      render(null, host);
      render(composer(), host);
      await tick();
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "running late, sorry");
      await tick();
      calls[1]!.resolve();
      await tick();
      expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("running late, sorry");
    });

    it("keeps a newer send's id when an older send from a closed composer lands late", async () => {
      const { calls, onSend } = deferredSend();
      const composer = () => <MessageComposer draftKey="channel:general" label="Message" onSend={onSend} placeholder="Say something" />;
      const host = mount(composer());
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "hello");
      await tick();
      submit(host);
      await tick();

      // Reopened before the answer, edited and sent again; then the first send lands and the second fails.
      render(null, host);
      render(composer(), host);
      await tick();
      typeInto(host.querySelector("textarea") as HTMLTextAreaElement, "hello there");
      await tick();
      submit(host);
      await tick();
      calls[0]!.resolve();
      await tick();
      calls[1]!.reject(new Error("no answer"));
      await tick();

      // The retry repeats the second send's id, so the node can answer with it if it did arrive.
      submit(host);
      await tick();
      expect(onSend).toHaveBeenCalledTimes(3);
      expect(idOf(onSend, 2)).toBe(idOf(onSend, 1));
      expect(idOf(onSend, 1)).not.toBe(idOf(onSend, 0));
    });
  });
});
