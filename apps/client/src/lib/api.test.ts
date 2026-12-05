import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, fetchJson, requestJson } from "./api";
import { requestErrorText } from "./request-errors";
import { resetTransportStateForTests } from "./transport";

beforeEach(() => {
  resetTransportStateForTests(); // no session → encryptedFetch is a plain passthrough
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ApiError carries the status and server code (review 2026-09-25)", () => {
  it("fetchJson throws an ApiError with status 404 and the server's code, not just localized text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "Channel does not exist", code: "channel_not_found" }), { status: 404 })),
    );

    const failure = await fetchJson("/api/messages/ghost").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(404);
    expect((failure as ApiError).code).toBe("channel_not_found");
    // The message is the (localized) server text — which is exactly why callers must not string-match it.
    expect((failure as ApiError).message).not.toMatch(/404$/);
  });

  it("falls back to a status message when the body isn't JSON, and requestJson throws the same type", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));

    const failure = await requestJson("POST", "/api/reports", {}).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(500);
    expect((failure as ApiError).code).toBeUndefined();
    expect((failure as ApiError).message).toBe("Request failed: 500");
  });

  it("shows a full disk on the host in its own words, not as a generic or out-of-range failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "The host's storage is full or can't be written to", code: "storage_unavailable" }), {
            status: 507,
          }),
      ),
    );

    const failure = await requestJson("POST", "/api/messages", {}).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(507);
    expect((failure as ApiError).code).toBe("storage_unavailable");
    const text = "The host's device is out of storage, so nothing can be saved right now. Tell the host.";
    expect((failure as ApiError).message).toBe(text);
    // What the send path and the other actions put in the error banner.
    expect(requestErrorText(failure, "fallback", "kept in the box")).toBe(text);
  });
});
