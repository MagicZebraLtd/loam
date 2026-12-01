import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiError } from "./api";
import { isNetworkFailure, requestErrorText } from "./request-errors";
import { resetTransportStateForTests, SessionMissingError } from "./transport";

// What a member reads when a request fails: never the browser's own English text for a
// network that is out of reach, and a rescan only when the node really holds another key.

const UNREACHABLE = "Can't reach the network right now. LOAM keeps trying.";
const PIN_BROKEN_KEY = `loam.transportPinBroken.${window.location.origin}`;

beforeEach(() => {
  resetTransportStateForTests();
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe("requestErrorText", () => {
  it("says the network can't be reached for what a browser throws when it is out of range", () => {
    for (const thrown of [
      new TypeError("Failed to fetch"),
      new TypeError("Load failed"),
      new TypeError("NetworkError when attempting to fetch resource."),
      new DOMException("signal is aborted without reason", "AbortError"),
      new DOMException("The operation was aborted.", "AbortError"),
      new DOMException("The operation timed out.", "TimeoutError"),
    ]) {
      expect(isNetworkFailure(thrown), thrown.message).toBe(true);
      expect(requestErrorText(thrown, "fallback")).toBe(UNREACHABLE);
    }
  });

  it("uses the caller's sentence for a send, which says the message is still in the box", () => {
    expect(requestErrorText(new TypeError("Failed to fetch"), "fallback", "kept in the box")).toBe("kept in the box");
  });

  it("treats a missing session as out of reach while the pin holds, and asks for a new scan once it is broken", () => {
    expect(requestErrorText(new SessionMissingError(), "fallback", "kept in the box")).toBe("kept in the box");

    localStorage.setItem(PIN_BROKEN_KEY, "1");
    expect(requestErrorText(new SessionMissingError(), "fallback")).toContain("Scan the node's current join QR code to reconnect.");
  });

  it("leaves a refusal from the node, and its code, exactly as it was", () => {
    const refusal = new ApiError(403, { error: "You can't post here", code: "channel_posting_restricted" }, "fallback");
    expect(requestErrorText(refusal, "fallback")).toBe(refusal.message);
    expect(refusal.code).toBe("channel_posting_restricted");
    expect(isNetworkFailure(refusal)).toBe(false);
  });

  it("keeps any other error's own text, and the fallback for something that is not an error", () => {
    expect(requestErrorText(new Error("The server returned an unrecognised user payload."), "fallback")).toBe(
      "The server returned an unrecognised user payload.",
    );
    expect(requestErrorText("nope", "fallback")).toBe("fallback");
  });
});
