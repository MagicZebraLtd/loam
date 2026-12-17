import { createTransportIdentity, openTransport, sealTransport, transportServerAccept } from "@loam/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  acceptPendingHostKey,
  apiUrl,
  captureJoinKey,
  clearCachedHostPublicKey,
  clearStoredIdentityToken,
  encryptedFetch,
  encryptedImageUrl,
  bindSessionForTests,
  ensureSession,
  fingerprint,
  getCachedHostPublicKey,
  getHostKeyMismatch,
  getPendingHostKeyChange,
  getSession,
  inviteQrHostKey,
  isHostKeyPinBroken,
  isSessionQrVerified,
  handleWsFrame,
  isTunnelActive,
  joinKeyPresentAtStartup,
  logoutSecureIdentity,
  mayFallBackToPlaintext,
  reestablishSession,
  rejectPendingHostKey,
  releaseImageUrl,
  retainImageUrl,
  resumeIdentity,
  resetTransportStateForTests,
  setMintSuppressed,
  snapshotForWipe,
  subscribeSessionReplaced,
  wipeServerCredentials,
  SERVER_URL_KEY,
  TransportNeedsQrError,
  UnsealedResponseError,
  wsUrl,
} from "./transport";
import { openTunnelRequest, sealedTunnelReply, TUNNEL_REQUEST_AAD, tunnelDescriptorReply, tunnelRefusalAad } from "../test-support/tunnel";

/** Simulates the server side of a handshake for a given host identity: parses the client's hello,
 * runs the real `transportServerAccept`, and returns the JSON body `/api/transport/handshake` sends. */
function handshakeResponseBody(
  hostSecretKey: string,
  hostPublicKey: string,
  requestBody: string,
): { status: number; json: unknown } {
  const { clientEphemeralPublic } = JSON.parse(requestBody) as { clientEphemeralPublic: string };
  const accepted = transportServerAccept({ hostSecret: hostSecretKey, clientEphemeralPublic });
  return {
    status: 200,
    json: { sessionId: "sess-1", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey },
  };
}

/** The aad a node seals its reply to an `r: 2` request under (docs/08 "Response binding"). */
function responseAad(method: string, url: string, seq: number, status: number): string {
  return `loam.transport.response.v2 ${JSON.stringify([method, url, seq, status])}`;
}

/** The aad of a refusal a node sent before it read the request's sequence (`encStatus2`). */
function refusalAad(method: string, url: string, status: number): string {
  return `loam.transport.refusal.v2 ${JSON.stringify([method, url, status])}`;
}

/** Where the module keeps this origin's identity token record, `{ k: hostKey, t: token }`. */
function tokenRecordKey(): string {
  return `loam.identityToken.v2.${window.location.origin}`;
}

/** Where earlier releases kept the bare token for this origin. */
function legacyTokenKey(): string {
  return `loam.identityToken.${window.location.origin}`;
}

/** Store `token` for this origin as issued under `hostKey`, in the module's own format. */
function seedTokenRecord(hostKey: string, token: string): void {
  localStorage.setItem(tokenRecordKey(), JSON.stringify({ k: hostKey, t: token }));
}

/** This origin's stored identity token record, parsed, or null. */
function storedTokenRecord(): { k: string; t: string } | null {
  const raw = localStorage.getItem(tokenRecordKey());
  return raw === null ? null : (JSON.parse(raw) as { k: string; t: string });
}

describe("transport", () => {
  beforeEach(() => {
    resetTransportStateForTests();
    localStorage.clear();
    window.location.hash = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    window.location.hash = "";
  });

  describe("apiUrl", () => {
    it("is server-relative with no configured server override", () => {
      expect(apiUrl("/api/config")).toBe("/api/config");
    });

    it("prefixes a configured server origin override", () => {
      localStorage.setItem(SERVER_URL_KEY, "http://192.168.1.5:3001");
      expect(apiUrl("/api/config")).toBe("http://192.168.1.5:3001/api/config");
    });

    it("falls back to the captured server-origin snapshot after the override is removed mid-wipe (docs/20 round-5 H1)", () => {
      localStorage.setItem(SERVER_URL_KEY, "http://192.168.1.9:3001");
      snapshotForWipe(); // capture token + origin before announcing the wipe to other tabs
      // A sibling tab (or this wipe's own local purge) removes the stored origin — the in-flight server
      // credential cleanup must still target the right node via the snapshot, not fall back to relative.
      localStorage.removeItem(SERVER_URL_KEY);
      expect(apiUrl("/api/session/end")).toBe("http://192.168.1.9:3001/api/session/end");
    });
  });

  describe("encryptedFetch (off mode / no session)", () => {
    it("is a byte-for-byte passthrough with no body", async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const response = await encryptedFetch("GET", "/api/channels");

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith("/api/channels", {
        method: "GET",
        credentials: "include",
        headers: undefined,
        signal: undefined,
        body: undefined,
      });
      expect(await response.json()).toEqual({ ok: true });
    });

    it("is a byte-for-byte passthrough with a JSON body", async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      await encryptedFetch("POST", "/api/messages", { body: "hi" });

      expect(fetchMock).toHaveBeenCalledWith("/api/messages", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        signal: undefined,
        body: JSON.stringify({ body: "hi" }),
      });
    });
  });

  describe("ensureSession", () => {
    it("off mode never establishes a session", async () => {
      await ensureSession("off");
      expect(getSession()).toBeUndefined();
    });

    it("throws TransportNeedsQrError in required mode with no host key available", async () => {
      await expect(ensureSession("required")).rejects.toBeInstanceOf(TransportNeedsQrError);
      expect(getSession()).toBeUndefined();
    });

    it("optional mode with no host key silently leaves no session (no throw)", async () => {
      await expect(ensureSession("optional")).resolves.toBeUndefined();
      expect(getSession()).toBeUndefined();
    });

    it("optional mode performs a real handshake against the config host key when no QR key is present", async () => {
      const host = createTransportIdentity();
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);

      const session = getSession();
      expect(session).toBeDefined();
      expect(session?.hostPublicKey).toBe(host.publicKey);
      expect(session?.sessionId).toBe("sess-1");
      expect(getHostKeyMismatch()).toBe(false);
    });

    it("required mode NEVER falls back to the config host key — only a QR-delivered key is trusted (docs/08)", async () => {
      // A MITM node can advertise any `transportPublicKey` it likes over `/api/config` — that channel
      // isn't out-of-band-authenticated. If `required` mode trusted it as a fallback, an active
      // attacker could hand out its own key and defeat the entire point of requiring the QR. This is
      // the regression test for that: even with a configHostKey present, no QR key means no session.
      const host = createTransportIdentity();
      const fetchMock = vi.fn(async () => {
        throw new Error("must not attempt a handshake without a QR-delivered key in required mode");
      });
      vi.stubGlobal("fetch", fetchMock);

      await expect(ensureSession("required", host.publicKey)).rejects.toBeInstanceOf(TransportNeedsQrError);

      expect(getSession()).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("required mode DOES establish a session once a QR key is available, ignoring a disagreeing config key", async () => {
      const host = createTransportIdentity();
      const impostor = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;

      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        // The server side only knows about `host`'s keypair — proof the QR key (not the impostor
        // config key) is what actually gets used for the handshake.
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", impostor.publicKey);

      const session = getSession();
      expect(session?.hostPublicKey).toBe(host.publicKey);
      expect(getHostKeyMismatch()).toBe(true);
    });

    it("a QR key forces encryption even when config advertises \"off\" — defeats a MITM downgrade (docs/08)", async () => {
      // `/api/config` is unauthenticated, so its `transportEncryption` value is attacker-mutable: a
      // network MITM could flip it to "off" to strip encryption while the user believes their scanned
      // QR protected them. A present QR key (freshly scanned OR cached from a prior verified join) must
      // pin the join to an encrypted session regardless of the advertised mode.
      const host = createTransportIdentity();
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      // Freshly scanned QR (#k=) with a config that says "off": still handshakes, still encrypts.
      window.location.hash = `#k=${host.publicKey}`;
      await ensureSession("off", undefined);
      expect(getSession()?.hostPublicKey).toBe(host.publicKey);
      expect(getCachedHostPublicKey()).toBe(host.publicKey);

      // A later boot/reconnect with no fragment but a cached key and an "off" config must not downgrade.
      // The live session (bound to the QR key) is REUSED rather than re-handshaked (docs/20 — a blind
      // re-handshake would orphan a live WS), but it stays encrypted against the QR key: no downgrade.
      fetchMock.mockClear();
      await ensureSession("off", undefined);
      expect(fetchMock).not.toHaveBeenCalled(); // reused, not re-handshaked
      expect(getSession()?.hostPublicKey).toBe(host.publicKey); // still encrypted against the QR key

      // With no live session, a cached QR key still forces a fresh encrypted handshake (no downgrade).
      resetTransportStateForTests();
      localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, host.publicKey);
      fetchMock.mockClear();
      await ensureSession("off", undefined);
      expect(fetchMock).toHaveBeenCalled();
      expect(getSession()?.hostPublicKey).toBe(host.publicKey);
    });

    it("prefers a QR-delivered (#k=) key over the config key and flags a mismatch when they disagree", async () => {
      const host = createTransportIdentity();
      const impostor = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;

      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        // The server side only knows about `host`'s keypair — the client trusts the QR key
        // regardless, which is exactly the property under test.
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", impostor.publicKey);

      expect(getHostKeyMismatch()).toBe(true);
      expect(getSession()?.hostPublicKey).toBe(host.publicKey);
      // The QR key is cached for this origin and the fragment is stripped from the visible URL.
      expect(getCachedHostPublicKey()).toBe(host.publicKey);
      expect(window.location.hash).toBe("");
    });
  });

  describe("encryptedFetch (with a live session)", () => {
    it("seals the request body as { enc } and unseals a sealed { enc } response", async () => {
      const host = createTransportIdentity();
      let sessionKeyOnServer: string | undefined;
      let capturedRequestBody: unknown;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string })
              .clientEphemeralPublic,
          });
          sessionKeyOnServer = accepted.sessionKey;
          return new Response(
            JSON.stringify({
              sessionId: "sess-42",
              hostEphemeralPublic: accepted.hostEphemeralPublic,
              hostPublicKey: host.publicKey,
            }),
            { status: 200 },
          );
        }

        // A content request: the wire body must be `{ enc }`, never the plaintext object.
        const wireBody = JSON.parse(init.body as string) as { enc: string };
        expect(wireBody.enc).toBeTypeOf("string");
        capturedRequestBody = wireBody;

        const aad = `${init.method} ${url}`;
        const opened = openTransport(sessionKeyOnServer!, wireBody.enc, aad);
        expect(opened).not.toBeNull();
        // The sealed plaintext is the `{ s, r, b }` anti-replay envelope: sequence 1 (first request on a
        // fresh session), asking for a sequence-bound response, carrying the body under `b`.
        expect(JSON.parse(opened!)).toEqual({ s: 1, r: 2, b: { text: "hello" } });

        const sealedResponse = sealTransport(sessionKeyOnServer!, JSON.stringify({ id: "msg_1" }), responseAad(init.method!, url, 1, 200));
        return new Response(JSON.stringify({ enc: sealedResponse }), {
          status: 200,
          headers: { "x-loam-enc": "1" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      const response = await encryptedFetch("POST", "/api/messages", { text: "hello" });

      expect(capturedRequestBody).toBeDefined();
      expect(await response.json()).toEqual({ id: "msg_1" });
    });

    it("assigns a strictly increasing per-session sequence to each sealed request (anti-replay)", async () => {
      const host = createTransportIdentity();
      let serverKey: string | undefined;
      const seqs: number[] = [];

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string })
              .clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        const wire = JSON.parse(init.body as string) as { enc: string };
        const opened = openTransport(serverKey!, wire.enc, `${init.method} ${url}`);
        seqs.push((JSON.parse(opened!) as { s: number }).s);
        return new Response(null, { status: 204 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      // The fake node answers unsealed, which the client refuses; only the requests matter here.
      await encryptedFetch("POST", "/api/messages", { n: 1 }).catch(() => undefined);
      await encryptedFetch("POST", "/api/messages", { n: 2 }).catch(() => undefined);
      await encryptedFetch("DELETE", "/api/messages/x").catch(() => undefined);

      expect(seqs).toEqual([1, 2, 3]);
    });
  });

  describe("re-handshake retry on a stale session", () => {
    /** A fresh handshake responder bound to a host identity — used both for the initial
     * `ensureSession` and for the transparent re-handshake `attemptFetch` triggers. */
    function handshakeResponder(host: ReturnType<typeof createTransportIdentity>) {
      return async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      };
    }

    it("re-handshakes exactly once on a 401 for a SAFE request, then retries and succeeds", async () => {
      const host = createTransportIdentity();
      let contentCalls = 0;
      let handshakeCalls = 0;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakeCalls += 1;
          return handshakeResponder(host)(url, init);
        }

        contentCalls += 1;

        if (contentCalls === 1) {
          // The session the server knew about has expired: reject the first content request.
          return new Response(null, { status: 401 });
        }

        // Retry after the transparent re-handshake succeeds — a real session is live again, so seal a
        // real response the same way the server would.
        const session = getSession();
        expect(session).toBeDefined();
        // Bound to the sequence this retry carried (the latest one on the fresh session).
        const sealed = sealTransport(session!.key, JSON.stringify({ ok: true }), responseAad("GET", url, session!.seq, 200));
        return new Response(JSON.stringify({ enc: sealed }), { status: 200, headers: { "x-loam-enc": "1" } });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      expect(handshakeCalls).toBe(1);

      const response = await encryptedFetch("GET", "/api/channels");

      // Exactly one retry: two content attempts, and exactly one *additional* handshake (the
      // transparent re-handshake), never more.
      expect(contentCalls).toBe(2);
      expect(handshakeCalls).toBe(2);
      expect(await response.json()).toEqual({ ok: true });
      expect(getSession()).toBeDefined();
    });

    it("does NOT retry a MUTATION on an unsealed outer 401 — never replays it (docs/20 H4)", async () => {
      // The outer 401 status is outside the AEAD: a network middleman could forge it on a POST the server
      // actually processed, stripping x-loam-enc. Auto-retrying would REPLAY the mutation (duplicate
      // message / repeated admin op). So a mutating method surfaces the 401 unretried.
      const host = createTransportIdentity();
      let contentCalls = 0;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          return handshakeResponder(host)(url, init);
        }
        contentCalls += 1;
        return new Response(null, { status: 401 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      const response = await encryptedFetch("POST", "/api/messages", { text: "hi" });

      // The POST was sent exactly once and the 401 surfaced — no re-handshake-and-replay.
      expect(contentCalls).toBe(1);
      expect(response.status).toBe(401);
    });

    it("gives up after one retry — does not loop on a session that keeps failing", async () => {
      const host = createTransportIdentity();
      let contentCalls = 0;
      let handshakeCalls = 0;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakeCalls += 1;
          return handshakeResponder(host)(url, init);
        }

        contentCalls += 1;
        // Every content request 401s, however many times it's retried.
        return new Response(null, { status: 401 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      expect(handshakeCalls).toBe(1);

      const response = await encryptedFetch("GET", "/api/channels");

      // Exactly one retry: two content attempts, one re-handshake — never an infinite loop.
      expect(contentCalls).toBe(2);
      expect(handshakeCalls).toBe(2);
      expect(response.status).toBe(401);
    });

    it("gives up after one retry when the response claims encryption but fails to decrypt twice", async () => {
      const host = createTransportIdentity();
      let contentCalls = 0;
      let handshakeCalls = 0;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakeCalls += 1;
          return handshakeResponder(host)(url, init);
        }

        contentCalls += 1;
        // Claims to be sealed (`x-loam-enc: "1"`) but the payload can't be opened under any session
        // key the client holds — e.g. a server that rotated its own session state unexpectedly.
        return new Response(JSON.stringify({ enc: "not-a-real-sealed-payload" }), {
          status: 200,
          headers: { "x-loam-enc": "1" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);

      await expect(encryptedFetch("GET", "/api/channels")).rejects.toThrow("Transport session expired");

      expect(contentCalls).toBe(2);
      expect(handshakeCalls).toBe(2);
    });

    it("does NOT retry a decrypt failure on a mutating method — the server already applied it (docs/08)", async () => {
      // Unlike a 401 (refused before the handler ran), a response claiming `x-loam-enc: 1` means the
      // server's handler already executed and produced a reply — we just can't read it back. Retrying
      // a POST/PATCH/DELETE here would silently re-send (and the server would re-apply) the same
      // mutation. Only safe (GET/HEAD) methods may retry that case; this is the regression test.
      const host = createTransportIdentity();
      let contentCalls = 0;
      let handshakeCalls = 0;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakeCalls += 1;
          return handshakeResponder(host)(url, init);
        }

        contentCalls += 1;
        return new Response(JSON.stringify({ enc: "not-a-real-sealed-payload" }), {
          status: 200,
          headers: { "x-loam-enc": "1" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);

      await expect(encryptedFetch("POST", "/api/messages", { text: "hi" })).rejects.toThrow(
        "Transport session expired",
      );

      // No retry at all: one content attempt, no additional (re-handshake) call.
      expect(contentCalls).toBe(1);
      expect(handshakeCalls).toBe(1);
    });

    it("concurrent 401s share ONE in-flight re-handshake (docs/20 §5.6/§9 — no multi-identity mint)", async () => {
      // Two parallel GETs both 401 on the same expired session. Without the in-flight guard each would
      // handshake independently (two fresh sessions/identities); with it they share one re-handshake.
      const host = createTransportIdentity();
      let handshakeCalls = 0;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakeCalls += 1;
          return handshakeResponder(host)(url, init);
        }
        // Every content request 401s (unsealed → "transport expired"), so both fire their re-handshake.
        return new Response(null, { status: 401 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      expect(handshakeCalls).toBe(1);

      // Fire both concurrently: each 401s, each calls reHandshake — but they must coalesce into one.
      const [a, b] = await Promise.all([
        encryptedFetch("GET", "/api/channels"),
        encryptedFetch("GET", "/api/users"),
      ]);

      expect(a.status).toBe(401);
      expect(b.status).toBe(401);
      // Exactly one shared re-handshake for the burst: initial + 1, never initial + 2.
      expect(handshakeCalls).toBe(2);
    });
  });

  describe("mutations always carry a sealed envelope, even with no logical body (docs/08)", () => {
    it("seals an empty envelope for a bodyless mutation (POST/DELETE) under a live session", async () => {
      const host = createTransportIdentity();
      let capturedBody: unknown;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
          return new Response(JSON.stringify(json), { status });
        }

        capturedBody = init.body;
        return new Response(null, { status: 204 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      await encryptedFetch("POST", "/api/admin/sync/run", undefined).catch(() => undefined);

      // A plaintext-injected mutation body is rejected server-side unless it's `{ enc }` — a bodyless
      // mutation must still carry a (empty) envelope, never a bare absent body, to pass that gate.
      expect(typeof capturedBody).toBe("string");
      const wire = JSON.parse(capturedBody as string) as { enc: string };
      expect(wire.enc).toBeTypeOf("string");

      const session = getSession();
      const opened = openTransport(session!.key, wire.enc, "POST /api/admin/sync/run");
      // A bodyless mutation still seals the `{ s, r }` anti-replay envelope (no `b`).
      expect(JSON.parse(opened!)).toEqual({ s: 1, r: 2 });
    });

    it("sends a bodyless GET with no body, its sealed envelope in the x-loam-seq header", async () => {
      const host = createTransportIdentity();
      let capturedBody: unknown;
      let capturedSeq: string | undefined;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
          return new Response(JSON.stringify(json), { status });
        }

        capturedBody = init.body;
        capturedSeq = (init.headers as Record<string, string>)["x-loam-seq"];
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      await encryptedFetch("GET", "/api/channels").catch(() => undefined);

      expect(capturedBody).toBeUndefined();
      const opened = openTransport(getSession()!.key, capturedSeq!, "GET /api/channels");
      expect(JSON.parse(opened!)).toEqual({ s: 1, r: 2 });
    });

    it("refuses a sealed response bound to another sequence: a replayed old answer never passes as a new one", async () => {
      const host = createTransportIdentity();
      let captured: string | undefined;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
          return new Response(JSON.stringify(json), { status });
        }
        const key = getSession()!.key;
        // The first answer is genuine (bound to sequence 1); an on-path attacker keeps it and replays it as
        // the answer to the second request on the same route.
        captured ??= sealTransport(key, JSON.stringify({ messages: ["old"] }), responseAad("GET", url, 1, 200));
        return new Response(JSON.stringify({ enc: captured }), { status: 200, headers: { "x-loam-enc": "1" } });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      expect(await (await encryptedFetch("GET", "/api/messages/general")).json()).toEqual({ messages: ["old"] });
      // Sequence 2 gets sequence 1's answer: it doesn't open, and neither does the retry on a fresh session.
      await expect(encryptedFetch("GET", "/api/messages/general")).rejects.toThrow("Transport session expired");
      // A refusal sealed before the server read the sequence (`encStatus2`, the v2 refusal form) is only
      // taken with an error status, so it can't stand in for a success either.
      const early = sealTransport(getSession()!.key, JSON.stringify({ messages: ["old"] }), refusalAad("POST", "/api/messages/general", 200));
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ enc: "x", encStatus2: early }), { status: 200, headers: { "x-loam-enc": "1" } }));
      await expect(encryptedFetch("POST", "/api/messages/general", { body: "y" })).rejects.toThrow("Transport session expired");
      const refusal = sealTransport(getSession()!.key, JSON.stringify({ error: "Too many requests" }), refusalAad("POST", "/api/messages/general", 429));
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ enc: "x", encStatus2: refusal }), { status: 429, headers: { "x-loam-enc": "1" } }));
      const limited = await encryptedFetch("POST", "/api/messages/general", { body: "z" });
      expect(limited.status).toBe(429);
    });

    it("authenticates the status: a sealed answer relabelled with another status never opens", async () => {
      const host = createTransportIdentity();
      let respond: (key: string, url: string, init: RequestInit) => Response = () => new Response(null, { status: 500 });
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
          return new Response(JSON.stringify(json), { status });
        }
        return respond(getSession()!.key, url, init);
      });
      vi.stubGlobal("fetch", fetchMock);
      await ensureSession("optional", host.publicKey);

      // A genuine 200, bound to its sequence and status, relabelled as a 404 by an on-path attacker.
      respond = (key, url, init) => {
        const enc = sealTransport(key, JSON.stringify({ id: "msg_1" }), responseAad(init.method!, url, getSession()!.seq, 200));
        return new Response(JSON.stringify({ enc }), { status: 404, headers: { "x-loam-enc": "1" } });
      };
      await expect(encryptedFetch("POST", "/api/messages", { body: "x" })).rejects.toThrow("Transport session expired");

      // A 200 answered under the bare aad (the server saw no sequence, because the attacker stripped the
      // GET's x-loam-seq header), relabelled as an error: the bare `enc` is never opened, and `encStatus2`
      // names the status it was really sent with.
      respond = (key, url, init) => {
        const body = JSON.stringify({ messages: ["secret"] });
        const enc = sealTransport(key, body, `${init.method} ${url}`);
        const encStatus2 = sealTransport(key, body, refusalAad(init.method!, url, 200));
        return new Response(JSON.stringify({ enc, encStatus2 }), { status: 500, headers: { "x-loam-enc": "1" } });
      };
      await expect(encryptedFetch("POST", "/api/messages", { body: "y" })).rejects.toThrow("Transport session expired");
    });
  });

  describe("an optional-mode session never accepts an unsealed reply as content", () => {
    /** A fake node that handshakes as `host` and answers every content request with `reply`. */
    function optionalNode(host: ReturnType<typeof createTransportIdentity>, reply: (url: string, init: RequestInit) => Response) {
      return vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
          return new Response(JSON.stringify(json), { status });
        }
        return reply(url, init);
      });
    }

    it("refuses a forged plaintext 200 (a stripped seal) instead of returning it", async () => {
      const host = createTransportIdentity();
      const forgedCard = { meshId: "mesh.attacker", signPublicKey: "attacker", kxPublicKey: "attacker" };
      vi.stubGlobal(
        "fetch",
        optionalNode(host, () => new Response(JSON.stringify(forgedCard), { status: 200, headers: { "content-type": "application/json" } })),
      );

      await ensureSession("optional", host.publicKey);
      const failure = await encryptedFetch("GET", "/api/mesh/identity").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UnsealedResponseError);
      expect((failure as UnsealedResponseError).status).toBe(200);
      // A mutation's forged plaintext error is refused the same way: its text never reaches the screen.
      await expect(
        encryptedFetch("POST", "/api/messages", { body: "hi" }).then(() => "accepted"),
      ).rejects.toBeInstanceOf(UnsealedResponseError);
    });

    it("passes the pre-session refusals (401, 421, 503) through as content-free responses carrying only the stable code", async () => {
      const host = createTransportIdentity();
      let status = 421;
      vi.stubGlobal(
        "fetch",
        optionalNode(host, () => new Response(JSON.stringify({ error: "Attacker text", code: "attacker" }), { status })),
      );

      await ensureSession("optional", host.publicKey);
      for (const [refused, code] of [[421, "host_not_allowed"], [503, "node_resetting"], [401, "session_invalid"]] as const) {
        status = refused;
        const response = await encryptedFetch("POST", "/api/messages", { body: "hi" });
        expect(response.status).toBe(refused);
        const body = (await response.json()) as { error: string; code: string };
        expect(body.code).toBe(code);
        expect(body.error).not.toContain("Attacker");
      }
    });

    it("accepts the sealed empty 200 a node sends for a bodyless answer", async () => {
      const host = createTransportIdentity();
      vi.stubGlobal(
        "fetch",
        optionalNode(host, (url, init) => {
          const sealed = sealTransport(getSession()!.key, "", responseAad(init.method!, url, getSession()!.seq, 200));
          return new Response(JSON.stringify({ enc: sealed }), { status: 200, headers: { "x-loam-enc": "1" } });
        }),
      );

      await ensureSession("optional", host.publicKey);
      const response = await encryptedFetch("POST", "/api/typing", { channelId: "general" });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
    });

    it("leaves images and file downloads on the direct URL: they never pass through the sealed fetch", async () => {
      const host = createTransportIdentity();
      const node = optionalNode(host, () => new Response(new Uint8Array([0x89, 0x50]), { status: 200 }));
      vi.stubGlobal("fetch", node);

      await ensureSession("optional", host.publicKey);
      expect(await encryptedImageUrl("/api/avatars/avt_0123456789abcdef.webp")).toBe("/api/avatars/avt_0123456789abcdef.webp");
      expect(await encryptedImageUrl("/api/attachments/att_0123456789abcdef.bin")).toBe("/api/attachments/att_0123456789abcdef.bin");
      expect(node.mock.calls.filter(([url]) => url !== "/api/transport/handshake")).toHaveLength(0);
    });
  });

  describe("metadata-hiding tunnel (required mode, docs/08)", () => {
    it("routes every request through /api/transport/tunnel so the real path never hits the wire", async () => {
      const host = createTransportIdentity();
      // A QR key forces `required` mode → the tunnel.
      window.location.hash = `#k=${host.publicKey}`;
      let serverKey: string | undefined;
      let tunnelHits = 0;
      let capturedInner: { m: string; p: string; body?: unknown } | undefined;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string })
              .clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        // Anything else MUST be the opaque tunnel endpoint — never the real path.
        expect(url).toBe("/api/transport/tunnel");
        tunnelHits += 1;
        const wire = JSON.parse(init.body as string) as { enc: string };
        const opened = openTransport(serverKey!, wire.enc, TUNNEL_REQUEST_AAD);
        const envelope = JSON.parse(opened!) as { s: number; b: { m: string; p: string; body?: unknown } };
        capturedInner = envelope.b;
        // Reply with a sealed { s, m, p, status, contentType, bodyB64 } descriptor (standard base64, as
        // the server sends). The s/m/p bind the response to the request (docs/20 §9); the client verifies.
        return tunnelDescriptorReply(serverKey!, envelope, { status: 200, bodyB64: btoa(JSON.stringify({ ok: true, sawPath: envelope.b.p })) });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      // A sensitive query string — the whole point of the tunnel is that `q=secret` never appears.
      const res = await encryptedFetch("GET", "/api/search?q=secret");

      expect(tunnelHits).toBe(1);
      expect(capturedInner).toEqual({ m: "GET", p: "/api/search?q=secret" });
      expect(await res.json()).toEqual({ ok: true, sawPath: "/api/search?q=secret" });
    });

    it("tunnels a mutation with its body sealed inside the envelope", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let serverKey: string | undefined;
      let capturedInner: { m: string; p: string; body?: unknown } | undefined;

      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string })
              .clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        expect(url).toBe("/api/transport/tunnel");
        const wire = JSON.parse(init.body as string) as { enc: string };
        const opened = openTransport(serverKey!, wire.enc, TUNNEL_REQUEST_AAD);
        const envelope = JSON.parse(opened!) as { s: number; b: { m: string; p: string; body?: unknown } };
        capturedInner = envelope.b;
        return tunnelDescriptorReply(serverKey!, envelope, { status: 201, bodyB64: btoa(JSON.stringify({ id: "msg_1" })) });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      const res = await encryptedFetch("POST", "/api/messages", { type: "channelPost", channelId: "general", body: "hi" });

      // Method, path AND body all rode inside the sealed envelope — none on the wire path.
      expect(capturedInner).toEqual({ m: "POST", p: "/api/messages", body: { type: "channelPost", channelId: "general", body: "hi" } });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: "msg_1" });
    });

    /**
     * A node for a QR-pinned client that answers handshakes as `host` and hands every tunnel request, with its
     * envelope and the session key, to `reply`.
     */
    function tunnelNode(
      host: ReturnType<typeof createTransportIdentity>,
      reply: (envelope: { s: number; r?: unknown; b: { m: string; p: string; body?: unknown } }, sessionKey: string) => Response,
    ) {
      let serverKey: string | undefined;
      return vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        expect(url).toBe("/api/transport/tunnel");
        return reply(openTunnelRequest(serverKey!, init)!, serverKey!);
      });
    }

    it("surfaces a sealed non-descriptor tunnel reply with its own status instead of crashing", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      // The tunnel endpoint's own guard reply: a sealed errorBody, NOT a { status, bodyB64 } descriptor.
      vi.stubGlobal(
        "fetch",
        tunnelNode(host, (envelope, key) => sealedTunnelReply(key, envelope.s, JSON.stringify({ error: { message: "Invalid tunnel target" } }), 400)),
      );

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      const res = await encryptedFetch("GET", "/api/whatever");
      expect(res.status).toBe(400); // no throw; readable error Response
      expect(await res.json()).toEqual({ error: { message: "Invalid tunnel target" } });
    });

    it("asks for a reply bound to its sequence and status (r: 2) in every tunnel envelope", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const envelopes: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        tunnelNode(host, (envelope, key) => {
          envelopes.push(envelope.r);
          return tunnelDescriptorReply(key, envelope, { status: 200, bodyB64: btoa("{}") });
        }),
      );

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      await encryptedFetch("GET", "/api/channels");
      await encryptedFetch("POST", "/api/messages", { body: "hi" });
      expect(envelopes).toEqual([2, 2]);
    });

    it("hands a sealed 401 from the tunnel route to the caller as a 401", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const refusal = { error: "Resume an identity before tunnelling content", code: "session_invalid" };
      const node = tunnelNode(host, (envelope, key) => sealedTunnelReply(key, envelope.s, JSON.stringify(refusal), 401));
      vi.stubGlobal("fetch", node);

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      const res = await encryptedFetch("GET", "/api/channels");
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(refusal);
      // It opened, so it is the node's own answer: no re-handshake.
      expect(node.mock.calls.filter(([url]) => url === "/api/transport/handshake")).toHaveLength(1);
    });

    it("hands a 429 the node sealed before it read the sequence (encStatus2) to the caller as a 429", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const refusal = { error: "Too many requests", code: "rate_limited" };
      vi.stubGlobal(
        "fetch",
        tunnelNode(host, (_envelope, key) =>
          new Response(
            JSON.stringify({
              enc: sealTransport(key, JSON.stringify(refusal), "POST /api/transport/tunnel"),
              encStatus2: sealTransport(key, JSON.stringify(refusal), tunnelRefusalAad(429)),
            }),
            { status: 429, headers: { "x-loam-enc": "1" } },
          ),
        ),
      );

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      const res = await encryptedFetch("POST", "/api/messages", { body: "hi" });
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual(refusal);
    });

    it("never opens a refusal sealed for one tunnel request as the answer to the next", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let captured: Response | undefined;
      vi.stubGlobal(
        "fetch",
        tunnelNode(host, (envelope, key) => {
          if (captured === undefined) {
            captured = sealedTunnelReply(key, envelope.s, JSON.stringify({ error: "Not allowed", code: "admin_required" }), 403);
            return captured.clone();
          }
          // Someone on the path answers the next request with the first one's sealed refusal.
          return captured.clone();
        }),
      );

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      expect((await encryptedFetch("POST", "/api/messages", { body: "first" })).status).toBe(403);
      await expect(encryptedFetch("POST", "/api/messages", { body: "second" })).rejects.toThrow("Transport session expired");
    });

    it("no longer accepts a reply sealed under the bare tunnel aad", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      vi.stubGlobal(
        "fetch",
        tunnelNode(host, (envelope, key) => {
          const descriptor = { s: envelope.s, m: envelope.b.m, p: envelope.b.p, status: 200, contentType: "application/json", bodyB64: btoa("{}") };
          return new Response(JSON.stringify({ enc: sealTransport(key, JSON.stringify(descriptor), "POST /api/transport/tunnel") }), {
            status: 200,
            headers: { "x-loam-enc": "1" },
          });
        }),
      );

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      await expect(encryptedFetch("POST", "/api/messages", { body: "hi" })).rejects.toThrow("Transport session expired");
    });

    it("opens a tunnelled 204 as an empty 204", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      vi.stubGlobal("fetch", tunnelNode(host, (envelope, key) => tunnelDescriptorReply(key, envelope, { status: 204, bodyB64: "" })));

      await ensureSession("required", host.publicKey);
      bindSessionForTests();
      const res = await encryptedFetch("DELETE", "/api/channels/general/join-requests/user.ada");
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
    });
  });

  describe("resumeIdentity (docs/20 sealed identity binding)", () => {
    const RESUME_AAD = "POST /api/session/resume";

    /** A mock node that handshakes and answers `/api/session/resume`. `resume(token)` returns what the
     *  server should reply with, given the token the client presented (undefined = first-contact mint). */
    function mockNode(
      host: ReturnType<typeof createTransportIdentity>,
      resume: (token: string | undefined, serverKey: string, seq: number) => Response,
    ) {
      let serverKey: string | undefined;
      return vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        expect(url).toBe("/api/session/resume");
        const opened = openTransport(serverKey!, (JSON.parse(init.body as string) as { enc: string }).enc, RESUME_AAD);
        const envelope = JSON.parse(opened!) as { s: number; b: { token?: string } };
        return resume(envelope.b.token, serverKey!, envelope.s);
      });
    }

    /** A resume reply sealed the way the server seals an `r: 2` request: under the v2 response aad. `seq`
     *  defaults to the `s` the body echoes. */
    function sealedReply(serverKey: string, body: unknown, status = 200, seq = (body as { s?: number }).s): Response {
      return new Response(
        JSON.stringify({ enc: sealTransport(serverKey, JSON.stringify(body), responseAad("POST", "/api/session/resume", seq!, status)) }),
        { status, headers: { "x-loam-enc": "1" } },
      );
    }

    it("asks for a status-bound reply (r: 2) on every resume", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let sawR: unknown;
      let serverKey: string | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if (url === "/api/transport/handshake") {
            const accepted = transportServerAccept({
              hostSecret: host.secretKey,
              clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
            });
            serverKey = accepted.sessionKey;
            return new Response(
              JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
              { status: 200 },
            );
          }
          const opened = openTransport(serverKey!, (JSON.parse(init.body as string) as { enc: string }).enc, RESUME_AAD);
          const envelope = JSON.parse(opened!) as { s: number; r?: unknown };
          sawR = envelope.r;
          return sealedReply(serverKey!, { s: envelope.s, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token: "t" });
        }),
      );
      await ensureSession("required", host.publicKey);
      await resumeIdentity();
      expect(sawR).toBe(2);
    });

    it("keeps one identity for the page load when the browser refuses every storage write", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      // Reads work, writes throw: a full quota, or a WebView that allows none.
      const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      });
      const presented: (string | undefined)[] = [];
      vi.stubGlobal(
        "fetch",
        mockNode(host, (token, key, seq) => {
          presented.push(token);
          return sealedReply(key, { s: seq, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token: token ?? "minted-token" });
        }),
      );
      try {
        await ensureSession("required", host.publicKey);
        await expect(resumeIdentity()).resolves.toEqual({ currentUser: { id: "u" } });
        expect(getSession()?.bound).toBe(true);

        await resumeIdentity();
        expect(presented).toEqual([undefined, "minted-token"]);

        // Clearing it (a wipe, a logout) forgets the page's copy too.
        clearStoredIdentityToken();
        await resumeIdentity();
        expect(presented).toEqual([undefined, "minted-token", undefined]);
      } finally {
        setItem.mockRestore();
      }
    });

    it("snapshots for a wipe without throwing when storage is blocked entirely", () => {
      const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
      try {
        expect(() => snapshotForWipe()).not.toThrow();
        expect(apiUrl("/api/config")).toBe("/api/config");
      } finally {
        getItem.mockRestore();
      }
    });

    it("keeps the stored token on a forged 401 (x-loam-enc: 1, body that doesn't open)", async () => {
      // The outer status and the x-loam-enc header travel in the clear. An on-path attacker who drops the
      // real resume and answers 401 must not make the client throw its identity away.
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      seedTokenRecord(host.publicKey, "real-token");
      const presented: (string | undefined)[] = [];
      vi.stubGlobal(
        "fetch",
        mockNode(host, (token) => {
          presented.push(token);
          return new Response(JSON.stringify({ enc: "garbage" }), { status: 401, headers: { "x-loam-enc": "1" } });
        }),
      );
      await ensureSession("required", host.publicKey);
      await expect(resumeIdentity()).rejects.toThrow(/401/);
      expect(presented).toEqual(["real-token"]); // no tokenless mint follows
      expect(storedTokenRecord()).toEqual({ k: host.publicKey, t: "real-token" });
    });

    it("keeps the stored token on a 401 sealed for another sequence or status", async () => {
      // A genuine sealed reply replayed from an earlier request, or a sealed 200 relabelled as 401, must
      // not open under this request's binding either.
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      seedTokenRecord(host.publicKey, "real-token");
      const presented: (string | undefined)[] = [];
      vi.stubGlobal(
        "fetch",
        mockNode(host, (token, key, seq) => {
          presented.push(token);
          const relabelled = sealedReply(key, { error: { message: "x" } }, 200, seq);
          return new Response(relabelled.body, { status: 401, headers: { "x-loam-enc": "1" } });
        }),
      );
      await ensureSession("required", host.publicKey);
      await expect(resumeIdentity()).rejects.toThrow(/401/);
      expect(presented).toEqual(["real-token"]);
      expect(storedTokenRecord()).toEqual({ k: host.publicKey, t: "real-token" });
    });

    it("mints a fresh identity, stores the token, and returns currentUser (credentials omitted)", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let sawCredentials: RequestCredentials | undefined;
      const fetchMock = vi.fn(mockNode(host, (token, key, seq) => {
        expect(token).toBeUndefined(); // first contact: no stored token
        return sealedReply(key, { s: seq, m: "POST", p: "/api/session/resume", currentUser: { id: "user.aaaa" }, token: "tok-aaaa" });
      }));
      // Wrap to capture credentials on the resume call.
      const wrapped = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/session/resume") sawCredentials = init.credentials;
        return fetchMock(url, init);
      });
      vi.stubGlobal("fetch", wrapped);

      await ensureSession("required", host.publicKey);
      const { currentUser } = await resumeIdentity();
      expect(currentUser).toEqual({ id: "user.aaaa" });
      expect(sawCredentials).toBe("omit"); // the cookie is never sent on a bound resume
      // The stored token is presented on a subsequent resume.
      expect(getSession()?.bound).toBe(true);
    });

    it("rejects a response whose s/m/p don't match the request (response binding, docs/20 §9)", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const fetchMock = mockNode(host, (_token, key, seq) =>
        // Wrong sequence echoed back — a cross-fed reply. The client must refuse it.
        sealedReply(key, { s: seq + 99, m: "POST", p: "/api/session/resume", currentUser: { id: "x" }, token: "t" }, 200, seq),
      );
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      await expect(resumeIdentity()).rejects.toThrow(/did not match/);
    });

    it("recovers the SAME identity when a first-resume response is lost — same-session retry (docs/20 H2)", async () => {
      // The server processed the mint (making a first user admin) and bound the session, but the response
      // was lost. A same-session retry hits the server's idempotent cached result and recovers the SAME
      // admin identity + token — instead of re-handshaking and minting a second, non-admin user.
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let resumeCalls = 0;
      const fetchMock = mockNode(host, (_token, key, seq) => {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          throw new TypeError("network lost after the server bound the session");
        }
        return sealedReply(key, {
          s: seq,
          m: "POST",
          p: "/api/session/resume",
          currentUser: { id: "user.admin", isAdmin: true },
          token: "admin-tok",
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      await expect(resumeIdentity()).rejects.toThrow(); // first attempt: response lost
      const { currentUser } = await resumeIdentity(); // same-session retry recovers the cached identity
      expect((currentUser as { id: string; isAdmin: boolean }).id).toBe("user.admin");
      expect((currentUser as { isAdmin: boolean }).isAdmin).toBe(true);
      expect(storedTokenRecord()).toEqual({ k: host.publicKey, t: "admin-tok" });
      expect(resumeCalls).toBe(2); // no third mint
    });

    it("clears a rejected stored token and mints fresh exactly once", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      // Seed a stored token for this origin so the first resume presents it.
      seedTokenRecord(host.publicKey, "stale-token");
      const presented: (string | undefined)[] = [];
      const fetchMock = mockNode(host, (token, key, seq) => {
        presented.push(token);
        if (token !== undefined) {
          // The stale token is rejected with a SEALED 401 (from the handler, after decrypt).
          return sealedReply(key, { error: { message: "Invalid identity token" } }, 401, seq);
        }
        return sealedReply(key, { s: seq, m: "POST", p: "/api/session/resume", currentUser: { id: "user.new" }, token: "fresh" });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      const { currentUser } = await resumeIdentity();
      expect(presented).toEqual(["stale-token", undefined]); // tried stale, then minted fresh
      expect(currentUser).toEqual({ id: "user.new" });
    });

    it("logoutSecureIdentity revokes server-side and clears the local token", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let serverKey: string | undefined;
      let logoutHits = 0;
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        if (url === "/api/session/resume") {
          const opened = openTransport(serverKey!, (JSON.parse(init.body as string) as { enc: string }).enc, RESUME_AAD);
          const seq = (JSON.parse(opened!) as { s: number }).s;
          return sealedReply(serverKey!, { s: seq, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token: "tok" });
        }
        expect(url).toBe("/api/session/logout");
        expect(init.credentials).toBe("omit");
        logoutHits += 1;
        return new Response(JSON.stringify({ enc: sealTransport(serverKey!, JSON.stringify({ ok: true }), "POST /api/session/logout") }), {
          status: 200,
          headers: { "x-loam-enc": "1" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      await resumeIdentity();
      expect(storedTokenRecord()).toEqual({ k: host.publicKey, t: "tok" });

      const handled = await logoutSecureIdentity();
      expect(handled).toBe(true); // it handled a bound identity → caller must NOT also call session/end
      expect(logoutHits).toBe(1);
      expect(localStorage.getItem(tokenRecordKey())).toBeNull();
    });

    it("logoutSecureIdentity returns false and sends nothing for a purely anonymous session (docs/20 H3)", async () => {
      // No QR pin, no stored token → an anonymous optional session. There's no secure identity to revoke,
      // so it must report `false` (the caller then clears the cookie via session/end) and never POST logout.
      const host = createTransportIdentity();
      let logoutHits = 0;
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
          return new Response(JSON.stringify(json), { status });
        }
        if (url === "/api/session/logout") logoutHits += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey); // anonymous (no QR) → not bound
      const handled = await logoutSecureIdentity();
      expect(handled).toBe(false);
      expect(logoutHits).toBe(0);
    });

    /** A mock node that handshakes, resumes (mint), and drives `/api/session/logout` via `logout(hit)` —
     *  `hit` is the 1-based logout attempt number, so a test can make the first fail and a retry succeed. */
    function logoutMockNode(
      host: ReturnType<typeof createTransportIdentity>,
      logout: (hit: number, key: string) => Response,
    ) {
      let serverKey: string | undefined;
      let logoutHits = 0;
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        if (url === "/api/session/resume") {
          const opened = openTransport(serverKey!, (JSON.parse(init.body as string) as { enc: string }).enc, RESUME_AAD);
          const seq = (JSON.parse(opened!) as { s: number }).s;
          return sealedReply(serverKey!, { s: seq, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token: "tok" });
        }
        logoutHits += 1;
        return logout(logoutHits, serverKey!);
      });
      return { fetchMock, logoutHits: () => logoutHits };
    }

    it("logoutSecureIdentity retries once over a revived session but returns FALSE when it never confirms (docs/20 H3)", async () => {
      // A bound client whose transport session died: every logout POST is refused UNSEALED (onRequest 401),
      // so nothing is revoked. The outcome-driven logout must (a) RETRY once over a re-established session,
      // and (b) still report `false` — not a precondition-based `true` — so the wipe falls back to the cookie.
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const node = logoutMockNode(host, () => new Response(null, { status: 401 })); // always unsealed 401
      vi.stubGlobal("fetch", node.fetchMock);

      await ensureSession("required", host.publicKey);
      await resumeIdentity();
      const confirmed = await logoutSecureIdentity();
      expect(confirmed).toBe(false); // never confirmed → caller must still clear the cookie
      expect(node.logoutHits()).toBe(2); // first attempt + one retry after the re-establish
      expect(localStorage.getItem(tokenRecordKey())).toBeNull(); // token cleared locally
    });

    it("logoutSecureIdentity confirms TRUE when the retry over a revived session succeeds (docs/20 H3)", async () => {
      // The first logout fails unsealed (dead session); after re-establishing, the retry gets a sealed
      // { ok:true } → revocation confirmed (informational; the cookie clear runs unconditionally anyway).
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const node = logoutMockNode(host, (hit, key) =>
        hit === 1
          ? new Response(null, { status: 401 })
          : new Response(JSON.stringify({ enc: sealTransport(key, JSON.stringify({ ok: true }), "POST /api/session/logout") }), {
              status: 200,
              headers: { "x-loam-enc": "1" },
            }),
      );
      vi.stubGlobal("fetch", node.fetchMock);

      await ensureSession("required", host.publicKey);
      await resumeIdentity();
      const confirmed = await logoutSecureIdentity();
      expect(confirmed).toBe(true); // the retry landed
      expect(node.logoutHits()).toBe(2);
      expect(localStorage.getItem(tokenRecordKey())).toBeNull();
    });

    it("wipeServerCredentials still clears the cookie when the secure-logout re-handshake HANGS (docs/20 #3/H)", async () => {
      // Sol's failure mode: a stale logout 401s quickly, recovery re-handshakes, and that handshake is
      // blackholed (never resolves, ignores the abort signal). `wipeServerCredentials` must still hit the
      // deadline, proceed to the cookie-clear, and SETTLE — so the caller's local purge always runs.
      vi.useFakeTimers();
      try {
        const host = createTransportIdentity();
        window.location.hash = `#k=${host.publicKey}`;
        let serverKey: string | undefined;
        let handshakes = 0;
        let sessionEndCalled = false;
        const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
          if (url === "/api/transport/handshake") {
            handshakes += 1;
            if (handshakes >= 2) {
              return new Promise<Response>(() => {}); // the RECOVERY handshake hangs forever
            }
            const accepted = transportServerAccept({
              hostSecret: host.secretKey,
              clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
            });
            serverKey = accepted.sessionKey;
            return new Response(
              JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
              { status: 200 },
            );
          }
          if (url === "/api/session/resume") {
            const opened = openTransport(serverKey!, (JSON.parse(init.body as string) as { enc: string }).enc, RESUME_AAD);
            const seq = (JSON.parse(opened!) as { s: number }).s;
            return sealedReply(serverKey!, { s: seq, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token: "tok" });
          }
          if (url === "/api/session/logout") {
            return new Response(null, { status: 401 }); // unsealed → triggers the hanging recovery handshake
          }
          if (url === "/api/session/end") {
            // The cookie-clear that MUST still run — a bare, direct POST with the cookie (credentials:include).
            expect(init.method).toBe("POST");
            expect(init.credentials).toBe("include");
            sessionEndCalled = true;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        });
        vi.stubGlobal("fetch", fetchMock);

        await ensureSession("required", host.publicKey);
        await resumeIdentity();

        const wipe = wipeServerCredentials(1_000);
        await vi.advanceTimersByTimeAsync(1_000); // trip the logout deadline; the cookie-clear then runs
        await wipe;

        expect(sessionEndCalled).toBe(true); // the cookie-clear proceeded despite the hung logout
      } finally {
        vi.useRealTimers();
      }
    });

    it("uses the pre-erasure token snapshot for stale-session revocation after local storage is cleared (docs/20 #3 H1)", async () => {
      // The wipe erases local storage FIRST, but the server revocation must still recover a dead bound
      // session by re-establishing with the token. The snapshot (captured before erasure) is what makes
      // that possible even though localStorage is already empty.
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let serverKey: string | undefined;
      const resumeTokens: (string | undefined)[] = [];
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        if (url === "/api/session/resume") {
          const opened = openTransport(serverKey!, (JSON.parse(init.body as string) as { enc: string }).enc, RESUME_AAD);
          const env = JSON.parse(opened!) as { s: number; b: { token?: string } };
          resumeTokens.push(env.b.token);
          return sealedReply(serverKey!, { s: env.s, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token: "tok" });
        }
        if (url === "/api/session/logout") {
          return new Response(null, { status: 401 }); // dead session → triggers recovery re-establish
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 }); // session/end
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      await resumeIdentity(); // mint → resumeTokens: [undefined]; token "tok" stored
      expect(storedTokenRecord()).toEqual({ k: host.publicKey, t: "tok" });

      // Model the wipe order: snapshot BEFORE clearing local storage, then clear it, then revoke.
      snapshotForWipe();
      clearStoredIdentityToken();
      expect(localStorage.getItem(tokenRecordKey())).toBeNull();
      await wipeServerCredentials(1_000);

      // The recovery re-establish presented the SNAPSHOT token (not undefined) — so revocation could run
      // despite local storage being empty. Without the snapshot it would mint (suppressed) and skip recovery.
      expect(resumeTokens).toContain("tok");
    });

    it("setMintSuppressed blocks a fresh mint during a wipe (docs/20 H3 — no orphan)", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      setMintSuppressed(true);
      try {
        // A resume with no stored token would MINT — suppressed during a wipe, so it throws instead.
        await expect(resumeIdentity()).rejects.toThrow(/suppressed/);
      } finally {
        setMintSuppressed(false);
      }
    });

    it("does NOT persist a token while a wipe is in progress — no credential repopulation (docs/20 CR#2)", async () => {
      // An in-flight resume that lands mid-wipe (mint suppressed) must not re-write the identity token the
      // wipe just cleared. Here a resume with the stored token succeeds and the server returns a NEW token,
      // but `storeIdentityToken` is gated, so localStorage is not repopulated.
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      seedTokenRecord(host.publicKey, "stored-token");
      const fetchMock = mockNode(host, (_token, serverKey, seq) =>
        sealedReply(serverKey, { s: seq, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token: "new-token" }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      setMintSuppressed(true);
      try {
        await resumeIdentity(); // resumes with "stored-token"; server returns "new-token"
      } finally {
        setMintSuppressed(false);
      }
      // The new token was NOT written — the credential the wipe cleared can't be repopulated mid-wipe.
      expect(storedTokenRecord()).toEqual({ k: host.publicKey, t: "stored-token" });
    });

    it("resumeIdentity refuses to bind over a non-QR-verified (optional) session (docs/20 L8)", async () => {
      const host = createTransportIdentity();
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      // Optional mode with NO QR pin → effective mode stays "optional"; the secret token must not be sent.
      await ensureSession("optional", host.publicKey);
      await expect(resumeIdentity()).rejects.toThrow(/non-QR-verified/);
    });

    it("drops a stale non-QR session when a later required join has no QR key, so it can't be resumed over (docs/20 #8)", async () => {
      const host = createTransportIdentity();
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      // 1) A live optional (config-key, NOT QR-verified) session exists.
      await ensureSession("optional", host.publicKey);
      expect(getSession()).toBeDefined();

      // 2) A later `required` join with NO QR key available must throw AND drop that stale session — so a
      //    subsequent resume can't seal the secret token over the un-QR-verified key (`lastParams.mode` is
      //    now "required", which the old caller-convention guard would have wrongly allowed).
      await expect(ensureSession("required", undefined)).rejects.toThrow(TransportNeedsQrError);
      expect(getSession()).toBeUndefined();
      await expect(resumeIdentity()).rejects.toThrow(); // no session to bind over
    });

    it("clearStoredIdentityToken drops the per-origin token in both storage formats", async () => {
      seedTokenRecord(createTransportIdentity().publicKey, "tok");
      localStorage.setItem(legacyTokenKey(), "legacy-tok");
      clearStoredIdentityToken();
      expect(localStorage.getItem(tokenRecordKey())).toBeNull();
      expect(localStorage.getItem(legacyTokenKey())).toBeNull();
    });

    describe("the token is bound to the host key it was issued under", () => {
      type Host = ReturnType<typeof createTransportIdentity>;

      afterEach(() => {
        delete (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey;
      });

      /**
       * A fake node at this origin whose identity can change (`node.host = …`), as when a different LOAM
       * network comes up at the same address. It answers handshakes as the current host, opens every sealed
       * resume to record which token it carried and to which host, and answers with that token, or a fresh
       * `minted-<n>` when none came. Every request's URL, headers and raw body are kept in `raw`.
       */
      function switchableNode(initial: Host) {
        const node = {
          host: initial,
          presented: [] as { hostKey: string; token: string | undefined }[],
          raw: [] as string[],
          minted: 0,
        };
        let serverKey: string | undefined;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string, init: RequestInit) => {
            node.raw.push(`${url} ${JSON.stringify(init.headers ?? {})} ${typeof init.body === "string" ? init.body : ""}`);
            if (url === "/api/transport/handshake") {
              const accepted = transportServerAccept({
                hostSecret: node.host.secretKey,
                clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
              });
              serverKey = accepted.sessionKey;
              return new Response(
                JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: node.host.publicKey }),
                { status: 200 },
              );
            }
            if (url === "/api/session/resume") {
              const opened = openTransport(serverKey!, (JSON.parse(init.body as string) as { enc: string }).enc, RESUME_AAD);
              const envelope = JSON.parse(opened!) as { s: number; b: { token?: string } };
              node.presented.push({ hostKey: node.host.publicKey, token: envelope.b.token });
              const token = envelope.b.token ?? `minted-${(node.minted += 1)}`;
              return sealedReply(serverKey!, { s: envelope.s, m: "POST", p: "/api/session/resume", currentUser: { id: "u" }, token });
            }
            throw new Error(`Unexpected fetch: ${url}`);
          }),
        );
        return node;
      }

      /** Join `node` by scanning its QR and bind an identity (the node mints `minted-1`), then reload the page:
       * module state goes, localStorage stays, and the record of requests starts empty. */
      async function joinThenReload(node: ReturnType<typeof switchableNode>): Promise<void> {
        window.location.hash = `#k=${node.host.publicKey}`;
        captureJoinKey();
        await ensureSession("required", node.host.publicKey);
        await resumeIdentity();
        expect(node.presented).toEqual([{ hostKey: node.host.publicKey, token: undefined }]);
        resetTransportStateForTests();
        node.presented.length = 0;
        node.raw.length = 0;
      }

      it("never seals a network's token to a different network that later answers at the same origin", async () => {
        const a = createTransportIdentity();
        const b = createTransportIdentity();
        const node = switchableNode(a);
        await joinThenReload(node); // holds pin A and A's token "minted-1"

        // Network B now answers at this address, and the person scans B's QR.
        node.host = b;
        window.location.hash = `#k=${b.publicKey}`;
        captureJoinKey();
        expect(getCachedHostPublicKey()).toBe(a.publicKey); // parked, not adopted
        await expect(ensureSession("required", b.publicKey)).rejects.toBeInstanceOf(TransportNeedsQrError);
        expect(isHostKeyPinBroken()).toBe(true);
        expect(getPendingHostKeyChange()?.matchesNode).toBe(true);
        expect(acceptPendingHostKey()).toBe(true);
        await ensureSession("required", b.publicKey);
        expect(isSessionQrVerified()).toBe(true);
        await resumeIdentity();

        expect(node.presented).toEqual([{ hostKey: b.publicKey, token: undefined }]);
        for (const request of node.raw) {
          expect(request).not.toContain("minted-1");
        }
        // B's fresh token replaces A's record, bound to B.
        expect(storedTokenRecord()).toEqual({ k: b.publicKey, t: "minted-2" });
      });

      it("still presents the token to the same key, on resume and on a reconnect", async () => {
        const a = createTransportIdentity();
        const node = switchableNode(a);
        await joinThenReload(node);

        captureJoinKey();
        await ensureSession("required", a.publicKey);
        await resumeIdentity();
        expect(await reestablishSession()).toBe(true);

        expect(node.presented).toEqual([
          { hostKey: a.publicKey, token: "minted-1" },
          { hostKey: a.publicKey, token: "minted-1" },
        ]);
        expect(storedTokenRecord()).toEqual({ k: a.publicKey, t: "minted-1" });
      });

      it("a reconnect after the pin was replaced presents no token", async () => {
        const a = createTransportIdentity();
        const b = createTransportIdentity();
        const node = switchableNode(a);
        await joinThenReload(node);

        // The host's own WebView on a node whose key changed (the launcher's key replaces the pin).
        node.host = b;
        (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = b.publicKey;
        captureJoinKey();
        await ensureSession("required");
        expect(await reestablishSession()).toBe(true);

        expect(node.presented).toEqual([{ hostKey: b.publicKey, token: undefined }]);
        expect(storedTokenRecord()).toEqual({ k: b.publicKey, t: "minted-2" });
      });

      it("migrates an earlier release's bare token, bound to the stored pin", async () => {
        const a = createTransportIdentity();
        const node = switchableNode(a);
        localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, a.publicKey);
        localStorage.setItem(legacyTokenKey(), "legacy-tok");

        captureJoinKey();
        await ensureSession("required", a.publicKey);
        await resumeIdentity();

        expect(node.presented).toEqual([{ hostKey: a.publicKey, token: "legacy-tok" }]);
        expect(localStorage.getItem(legacyTokenKey())).toBeNull();
        expect(storedTokenRecord()).toEqual({ k: a.publicKey, t: "legacy-tok" });
      });

      it("a bare token is bound to the pin the launcher's key replaces, never to the new key", async () => {
        const a = createTransportIdentity();
        const b = createTransportIdentity();
        const node = switchableNode(b);
        localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, a.publicKey);
        localStorage.setItem(legacyTokenKey(), "legacy-tok");
        (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = b.publicKey;

        captureJoinKey();
        await ensureSession("required");
        await resumeIdentity();

        expect(node.presented).toEqual([{ hostKey: b.publicKey, token: undefined }]);
        expect(localStorage.getItem(legacyTokenKey())).toBeNull();
        expect(storedTokenRecord()).toEqual({ k: b.publicKey, t: "minted-1" });
      });

      it("a bare token is bound to the pin an accepted key change replaces, never to the new key", async () => {
        const a = createTransportIdentity();
        const b = createTransportIdentity();
        const node = switchableNode(b);
        localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, a.publicKey);
        localStorage.setItem(legacyTokenKey(), "legacy-tok");
        // No `captureJoinKey`: the only migration on this path is the one inside the pin replacement.
        window.location.hash = `#k=${b.publicKey}`;

        await expect(ensureSession("required", b.publicKey)).rejects.toBeInstanceOf(TransportNeedsQrError);
        expect(acceptPendingHostKey()).toBe(true);
        expect(storedTokenRecord()).toEqual({ k: a.publicKey, t: "legacy-tok" });
        await ensureSession("required", b.publicKey);
        await resumeIdentity();

        expect(node.presented).toEqual([{ hostKey: b.publicKey, token: undefined }]);
        expect(localStorage.getItem(legacyTokenKey())).toBeNull();
        expect(storedTokenRecord()).toEqual({ k: b.publicKey, t: "minted-1" });
      });

      it("deletes a bare token stored with no pin, and never sends it", async () => {
        const a = createTransportIdentity();
        const node = switchableNode(a);
        localStorage.setItem(legacyTokenKey(), "orphan-tok");
        captureJoinKey();
        expect(localStorage.getItem(legacyTokenKey())).toBeNull();
        expect(localStorage.getItem(tokenRecordKey())).toBeNull();

        // The same with the first scan's `#k=` (the pin it sets must not adopt the orphan).
        localStorage.setItem(legacyTokenKey(), "orphan-tok");
        window.location.hash = `#k=${a.publicKey}`;
        await ensureSession("required", a.publicKey);
        await resumeIdentity();

        expect(node.presented).toEqual([{ hostKey: a.publicKey, token: undefined }]);
        expect(localStorage.getItem(legacyTokenKey())).toBeNull();
        expect(storedTokenRecord()).toEqual({ k: a.publicKey, t: "minted-1" });
      });

      it("ignores a malformed record", async () => {
        const a = createTransportIdentity();
        const node = switchableNode(a);
        const malformed = [
          "not json",
          "null",
          JSON.stringify("minted"),
          JSON.stringify([a.publicKey, "tok"]),
          JSON.stringify({ k: a.publicKey }),
          JSON.stringify({ t: "tok" }),
          JSON.stringify({ k: "", t: "tok" }),
          JSON.stringify({ k: a.publicKey, t: "" }),
          JSON.stringify({ k: a.publicKey, t: 5 }),
        ];
        for (const raw of malformed) {
          resetTransportStateForTests();
          localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, a.publicKey);
          localStorage.setItem(tokenRecordKey(), raw);
          await ensureSession("required", a.publicKey);
          await resumeIdentity();
        }
        expect(node.presented).toEqual(malformed.map(() => ({ hostKey: a.publicKey, token: undefined })));

        // A bare token beside a malformed record still migrates.
        resetTransportStateForTests();
        localStorage.setItem(tokenRecordKey(), "not json");
        localStorage.setItem(legacyTokenKey(), "legacy-tok");
        await ensureSession("required", a.publicKey);
        await resumeIdentity();
        expect(node.presented.at(-1)).toEqual({ hostKey: a.publicKey, token: "legacy-tok" });
      });

      it("the wipe snapshot's token is presented only to a session under the snapshot's key", async () => {
        const a = createTransportIdentity();
        const b = createTransportIdentity();
        const node = switchableNode(a);
        window.location.hash = `#k=${a.publicKey}`;
        await ensureSession("required", a.publicKey);
        await resumeIdentity(); // "minted-1" under A
        node.presented.length = 0;

        snapshotForWipe();
        clearStoredIdentityToken();
        localStorage.clear();
        setMintSuppressed(true);
        try {
          // Same key: the snapshot carries the revocation's re-bind.
          expect(await reestablishSession()).toBe(true);
          expect(node.presented).toEqual([{ hostKey: a.publicKey, token: "minted-1" }]);

          // A session under another key gets no token, and with minting suppressed no resume at all.
          node.host = b;
          (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = b.publicKey;
          captureJoinKey();
          await ensureSession("required");
          expect(getSession()?.hostPublicKey).toBe(b.publicKey);
          expect(await reestablishSession()).toBe(false);
          expect(node.presented).toEqual([{ hostKey: a.publicKey, token: "minted-1" }]);
        } finally {
          setMintSuppressed(false);
        }
      });

      it("a bare token still reaches the next resume when the browser refuses to store its record", async () => {
        const a = createTransportIdentity();
        const node = switchableNode(a);
        localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, a.publicKey);
        localStorage.setItem(legacyTokenKey(), "legacy-tok");
        // Reads work, writes fail: a full quota.
        const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
          throw new DOMException("quota", "QuotaExceededError");
        });
        try {
          captureJoinKey();
          await ensureSession("required", a.publicKey);
          await resumeIdentity();
        } finally {
          setItem.mockRestore();
        }

        expect(node.presented).toEqual([{ hostKey: a.publicKey, token: "legacy-tok" }]);
        // The bare token is gone, so a later pin change can't claim it.
        expect(localStorage.getItem(legacyTokenKey())).toBeNull();
      });

      describe("a key stored in another spelling of the same bytes", () => {
        const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const PIN_KEY = (): string => `loam.transportHostKey.${window.location.origin}`;

        /** The same 32-byte key with the last character's two unused low bits set. */
        function respelled(key: string): string {
          return key.slice(0, 42) + BASE64URL[BASE64URL.indexOf(key[42]!) | 1];
        }

        it("a respelled or padded pin is read in its one spelling, and the node's answer keeps it", async () => {
          for (const stored of [(key: string) => respelled(key), (key: string) => `${key}=`]) {
            resetTransportStateForTests();
            localStorage.clear();
            const a = createTransportIdentity();
            switchableNode(a);
            localStorage.setItem(PIN_KEY(), stored(a.publicKey));

            expect(getCachedHostPublicKey()).toBe(a.publicKey);
            await ensureSession("required", a.publicKey);
            expect(isHostKeyPinBroken()).toBe(false);
            expect(getSession()?.hostPublicKey).toBe(a.publicKey);
          }
        });

        it("a token record whose key is respelled is still presented to that key", async () => {
          const a = createTransportIdentity();
          const node = switchableNode(a);
          localStorage.setItem(PIN_KEY(), a.publicKey);
          seedTokenRecord(respelled(a.publicKey), "tok-1");

          await ensureSession("required", a.publicKey);
          await resumeIdentity();

          expect(node.presented).toEqual([{ hostKey: a.publicKey, token: "tok-1" }]);
        });

        it("a bare token migrates bound to the respelled pin's one spelling", async () => {
          const a = createTransportIdentity();
          const node = switchableNode(a);
          localStorage.setItem(PIN_KEY(), respelled(a.publicKey));
          localStorage.setItem(legacyTokenKey(), "legacy-tok");

          captureJoinKey();
          expect(storedTokenRecord()).toEqual({ k: a.publicKey, t: "legacy-tok" });
          await ensureSession("required", a.publicKey);
          await resumeIdentity();
          expect(node.presented).toEqual([{ hostKey: a.publicKey, token: "legacy-tok" }]);
        });

        it("a stored pin of other bytes still breaks against the node's key, and one that is not 32 bytes is absent", async () => {
          const a = createTransportIdentity();
          switchableNode(a);
          localStorage.setItem(PIN_KEY(), createTransportIdentity().publicKey);
          await expect(ensureSession("required", a.publicKey)).rejects.toBeInstanceOf(TransportNeedsQrError);
          expect(isHostKeyPinBroken()).toBe(true);

          resetTransportStateForTests();
          localStorage.clear();
          localStorage.setItem(PIN_KEY(), a.publicKey.slice(0, 42));
          expect(getCachedHostPublicKey()).toBeUndefined();
        });
      });
    });
  });

  describe("encryptedImageUrl", () => {
    it("is a raw same-origin passthrough when not tunnelling (no session)", async () => {
      expect(isTunnelActive()).toBe(false);
      expect(await encryptedImageUrl("/api/avatars/x.webp")).toBe("/api/avatars/x.webp");
    });

    it("reports the tunnel active only once a required-mode session exists", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      expect(isTunnelActive()).toBe(false);
      await ensureSession("required", host.publicKey);
      expect(isTunnelActive()).toBe(true);
    });

    it("tunnels a QR-joined client's pictures on an optional node too: the scanned key pins the join to required", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
          return new Response(JSON.stringify(json), { status });
        }),
      );

      await ensureSession("optional", host.publicKey);
      expect(isTunnelActive()).toBe(true);
    });

    it("FAILS CLOSED under the tunnel: a failed image fetch returns '' — never the raw plaintext URL (docs/20)", async () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      let serverKey: string | undefined;
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          const accepted = transportServerAccept({
            hostSecret: host.secretKey,
            clientEphemeralPublic: (JSON.parse(init.body as string) as { clientEphemeralPublic: string }).clientEphemeralPublic,
          });
          serverKey = accepted.sessionKey;
          return new Response(
            JSON.stringify({ sessionId: "s", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
            { status: 200 },
          );
        }
        // The tunnelled image GET fails at the server (e.g. transport session expired) — a sealed 404-ish
        // descriptor with a non-ok status, so the tunnel returns a non-ok Response.
        const envelope = openTunnelRequest(serverKey!, init)!;
        return tunnelDescriptorReply(serverKey!, envelope, { status: 404, bodyB64: btoa(JSON.stringify({ error: { message: "gone" } })) });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("required", host.publicKey);
      expect(isTunnelActive()).toBe(true);
      // The image can't be fetched → empty src, NOT a downgraded direct GET to the plaintext URL.
      expect(await encryptedImageUrl("/api/avatars/x.webp")).toBe("");
    });
  });

  describe("wsUrl", () => {
    it("passes the base URL through unchanged with no session", () => {
      expect(wsUrl("ws://host/ws")).toBe("ws://host/ws");
    });

    it("appends ?enc=<sessionId> once a session is live", async () => {
      const host = createTransportIdentity();
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);

      // Each socket also carries its own random `cn` (the challenge must repeat it).
      expect(wsUrl("ws://host/ws")).toMatch(new RegExp(`^ws://host/ws\\?enc=${encodeURIComponent("sess-1")}&cn=[A-Za-z0-9_-]{22}$`));
      expect(wsUrl("ws://host/ws?foo=bar")).toMatch(
        new RegExp(`^ws://host/ws\\?foo=bar&enc=${encodeURIComponent("sess-1")}&cn=[A-Za-z0-9_-]{22}$`),
      );
    });
  });

  describe("handleWsFrame (docs/20 §7 key-confirmation + connection binding)", () => {
    const WS_CHALLENGE_AAD = "loam.ws.challenge.v1";
    const WS_PROOF_AAD = "loam.ws.proof.v1";
    const wsFrameAad = (connectionId: string) => `loam.ws.frame.v1 ${connectionId}`;

    /** A live session and a new socket on it: the session key and the `cn` that socket sent. */
    async function liveSession(): Promise<{ key: string; cn: string }> {
      const host = createTransportIdentity();
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);
      await ensureSession("optional", host.publicKey);
      const key = getSession()?.key;
      expect(key).toBeDefined();
      // A new socket resets the per-connection challenge state.
      const url = wsUrl("ws://host/ws");
      return { key: key as string, cn: new URLSearchParams(url.split("?")[1]).get("cn") as string };
    }

    it("passes raw string frames through unchanged with no session", () => {
      expect(handleWsFrame("plain frame")).toEqual({ payload: "plain frame" });
      expect(handleWsFrame(42)).toEqual({ payload: "42" });
    });

    it("answers the challenge with a proof under the separate proof aad, then decodes app frames", async () => {
      const { key, cn } = await liveSession();
      const connectionId = "conn-abc";
      const nonce = "nonce-xyz";

      // The server's challenge (sealed under the challenge aad), repeating the socket's `cn`.
      const challenge = sealTransport(key, JSON.stringify({ type: "challenge", connectionId, nonce, cn }), WS_CHALLENGE_AAD);
      const answered = handleWsFrame(challenge);
      expect(answered.proof).toBeDefined();
      expect(answered.payload).toBeUndefined();
      // The proof opens under the PROOF aad (not the challenge aad — direction separation) and echoes it.
      const proofPlain = openTransport(key, answered.proof as string, WS_PROOF_AAD);
      expect(JSON.parse(proofPlain as string)).toEqual({ type: "proof", connectionId, nonce });

      // A connection-bound application frame `{ q, f }` now decodes to its inner payload.
      const frame = sealTransport(key, JSON.stringify({ q: 1, f: JSON.stringify({ type: "presence" }) }), wsFrameAad(connectionId));
      expect(handleWsFrame(frame)).toEqual({ payload: JSON.stringify({ type: "presence" }) });

      // A replayed (non-advancing) sequence is dropped.
      expect(handleWsFrame(frame)).toEqual({});
    });

    it("ignores frames before the challenge is answered and rejects a wrong-connection frame", async () => {
      const { key, cn } = await liveSession();
      // An application frame arriving before any challenge (wrong aad for the pre-confirm state) is ignored.
      const stray = sealTransport(key, JSON.stringify({ q: 1, f: "x" }), wsFrameAad("conn-1"));
      expect(handleWsFrame(stray)).toEqual({});
      expect(handleWsFrame("garbage")).toEqual({});

      // Answer a challenge for conn-1, then a frame sealed for a DIFFERENT connection id won't open.
      const challenge = sealTransport(key, JSON.stringify({ type: "challenge", connectionId: "conn-1", nonce: "n", cn }), WS_CHALLENGE_AAD);
      expect(handleWsFrame(challenge).proof).toBeDefined();
      const otherConn = sealTransport(key, JSON.stringify({ q: 1, f: "y" }), wsFrameAad("conn-2"));
      expect(handleWsFrame(otherConn)).toEqual({});
    });
  });

  describe("fingerprint", () => {
    it("is undefined with no session and no explicit key", () => {
      expect(fingerprint()).toBeUndefined();
    });

    it("is defined for an explicit key, and defaults to the live session's host key", async () => {
      const host = createTransportIdentity();
      expect(fingerprint(host.publicKey)).toBeTypeOf("string");

      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
        return new Response(JSON.stringify(json), { status });
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureSession("optional", host.publicKey);
      expect(fingerprint()).toBe(fingerprint(host.publicKey));
    });
  });
});

describe("review fixes 2026-09-04 (client transport)", () => {
  beforeEach(() => {
    resetTransportStateForTests();
    localStorage.clear();
    window.location.hash = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    window.location.hash = "";
  });

  function handshakeResponder(host: ReturnType<typeof createTransportIdentity>) {
    return async (_url: string, init: RequestInit) => {
      const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
      return new Response(JSON.stringify(json), { status });
    };
  }

  describe("no plaintext fallback for a QR-pinned client (the optional-mode downgrade hole)", () => {
    it("a cached QR key + a failed handshake on an advertised-optional node must NOT fall back to plaintext", async () => {
      const host = createTransportIdentity();
      localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, host.publicKey);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("network dropped the handshake");
        }),
      );

      await expect(ensureSession("optional", host.publicKey)).rejects.toThrow("network dropped the handshake");
      expect(getSession()).toBeUndefined();
      // The advertisement says optional, but the QR key pinned this join: no fallback.
      expect(mayFallBackToPlaintext("optional")).toBe(false);
    });

    it("with NO QR key an advertised-optional node may fall back to plaintext; required never does", async () => {
      const host = createTransportIdentity();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("network dropped the handshake");
        }),
      );

      await expect(ensureSession("optional", host.publicKey)).rejects.toThrow();
      expect(mayFallBackToPlaintext("optional")).toBe(true);
      expect(mayFallBackToPlaintext("required")).toBe(false);
      expect(mayFallBackToPlaintext("off")).toBe(false);
    });
  });

  describe("host key changed since the QR was scanned (post-Emergency-Reset stranding)", () => {
    it("a QR-pinned handshake against a node holding a DIFFERENT key marks the pin broken (keeps it) and demands a rescan", async () => {
      const scanned = createTransportIdentity(); // what the (stale) QR / cache says
      const current = createTransportIdentity(); // what the node actually holds now
      localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, scanned.publicKey);
      vi.stubGlobal("fetch", vi.fn(handshakeResponder(current)));

      const failure = await ensureSession("optional", current.publicKey).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TransportNeedsQrError);
      expect((failure as TransportNeedsQrError).reason).toBe("changed");
      // Fail closed: no session (never derived against the node's advertised key); the pin is KEPT and marked
      // broken, so the next boot reaches the rescan gate instead of looping on a doomed resume — and never
      // handshakes against whatever key the node (or an attacker) advertises (round-2 review).
      expect(getSession()).toBeUndefined();
      expect(getCachedHostPublicKey()).toBe(scanned.publicKey);
      expect(isHostKeyPinBroken()).toBe(true);
    });

    it("a config-key (non-QR) handshake that returns a different key is a plain retryable error", async () => {
      const advertised = createTransportIdentity();
      const current = createTransportIdentity();
      vi.stubGlobal("fetch", vi.fn(handshakeResponder(current)));

      const failure = await ensureSession("optional", advertised.publicKey).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(TransportNeedsQrError);
      expect(getSession()).toBeUndefined();
    });

    it("clearCachedHostPublicKey forgets the per-origin cached key", () => {
      const pinned = createTransportIdentity().publicKey;
      localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, pinned);
      expect(getCachedHostPublicKey()).toBe(pinned);
      clearCachedHostPublicKey();
      expect(getCachedHostPublicKey()).toBeUndefined();
    });
  });

  describe("session replacement notifies the socket owner (forged-401 deaf-socket hole)", () => {
    it("fires subscribers exactly once per successful re-handshake, and unsubscribe stops it", async () => {
      const host = createTransportIdentity();
      let contentCalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if (url === "/api/transport/handshake") {
            return handshakeResponder(host)(url, init);
          }
          contentCalls += 1;
          if (contentCalls === 1) {
            return new Response(null, { status: 401 }); // an unsealed (forgeable) 401 on a GET
          }
          const session = getSession();
          const sealed = sealTransport(session!.key, JSON.stringify({ ok: true }), responseAad("GET", url, session!.seq, 200));
          return new Response(JSON.stringify({ enc: sealed }), { status: 200, headers: { "x-loam-enc": "1" } });
        }),
      );

      const replaced = vi.fn();
      const unsubscribe = subscribeSessionReplaced(replaced);
      await ensureSession("optional", host.publicKey);
      expect(replaced).not.toHaveBeenCalled(); // the initial handshake replaces nothing

      await encryptedFetch("GET", "/api/channels");
      expect(replaced).toHaveBeenCalledTimes(1);

      unsubscribe();
      contentCalls = 0;
      await encryptedFetch("GET", "/api/channels");
      expect(replaced).toHaveBeenCalledTimes(1);
    });
  });
});

describe("review fixes 2026-09-04 (client transport) — round 2: a broken pin fails CLOSED", () => {
  beforeEach(() => {
    resetTransportStateForTests();
    localStorage.clear();
    window.location.hash = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    window.location.hash = "";
  });

  function handshakeResponder(host: ReturnType<typeof createTransportIdentity>) {
    return async (_url: string, init: RequestInit) => {
      const { status, json } = handshakeResponseBody(host.secretKey, host.publicKey, init.body as string);
      return new Response(JSON.stringify(json), { status });
    };
  }

  it("a mid-session re-handshake against a DIFFERENT key keeps the live session, keeps the pin, and never sends plaintext", async () => {
    const real = createTransportIdentity();
    const impostor = createTransportIdentity();
    localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, real.publicKey);
    let handshakes = 0;
    const contentRequests: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakes += 1;
          // The first handshake is the genuine node; every later one is an on-path attacker's.
          return handshakeResponder(handshakes === 1 ? real : impostor)(url, init);
        }
        contentRequests.push(init);
        return new Response(null, { status: 401 }); // a forged, unsealed 401 on a GET
      }),
    );

    await ensureSession("optional", real.publicKey);
    bindSessionForTests();
    const original = getSession();
    expect(original?.hostPublicKey).toBe(real.publicKey);

    // The request fails (an unsealed reply is never handed to the caller); it is NOT retried in plaintext.
    await expect(encryptedFetch("GET", "/api/channels")).rejects.toThrow("Transport session expired");
    expect(handshakes).toBe(2);
    // The still-valid session is untouched (the server never dropped it) and the pin is intact.
    expect(getSession()).toBe(original);
    expect(getCachedHostPublicKey()).toBe(real.publicKey);
    expect(isHostKeyPinBroken()).toBe(true);
    // Every content request went out under the session (tunnelled — a QR-pinned join is effective-required),
    // none as a bare cookie fetch.
    for (const init of contentRequests) {
      expect(init.credentials).toBe("omit");
      expect((init.headers as Record<string, string>)["x-loam-enc"]).toBe(original!.sessionId);
    }
  });

  it("a broken pin gates the NEXT boot with 'changed' without ever handshaking against the advertised key; a fresh scan clears it", async () => {
    const real = createTransportIdentity();
    const impostor = createTransportIdentity();
    localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, real.publicKey);
    localStorage.setItem(`loam.transportPinBroken.${window.location.origin}`, "1");
    const fetchMock = vi.fn(async () => {
      throw new Error("must not handshake while the pin is broken");
    });
    vi.stubGlobal("fetch", fetchMock);

    // A reload (module state reset) on an advertised-optional node that now advertises the attacker's key.
    resetTransportStateForTests();
    const failure = await ensureSession("optional", impostor.publicKey).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TransportNeedsQrError);
    expect((failure as TransportNeedsQrError).reason).toBe("changed");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getCachedHostPublicKey()).toBe(real.publicKey); // the pin is kept, not replaced
    expect(mayFallBackToPlaintext("optional")).toBe(false);
    // Nothing goes out in plaintext while gated.
    await expect(encryptedFetch("GET", "/api/channels")).rejects.toThrow(/encrypted session/);
    expect(() => wsUrl("ws://x/ws")).toThrow(/encrypted session/);
    expect(fetchMock).not.toHaveBeenCalled();

    // The operator's CURRENT QR (say, after an Emergency Reset the node is `real2`) re-establishes trust —
    // but only once the user explicitly accepts the changed key (a `#k=` never silently replaces a pin).
    const real2 = createTransportIdentity();
    window.location.hash = `#k=${real2.publicKey}`;
    vi.stubGlobal("fetch", vi.fn(handshakeResponder(real2)));
    await expect(ensureSession("optional", real2.publicKey)).rejects.toBeInstanceOf(TransportNeedsQrError);
    expect(getCachedHostPublicKey()).toBe(real.publicKey);
    expect(getPendingHostKeyChange()).toEqual({
      current: fingerprint(real.publicKey),
      next: fingerprint(real2.publicKey),
      matchesNode: true, // the node itself reports real2 (probed), so the rescanned QR is acceptable
    });
    expect(acceptPendingHostKey()).toBe(true);
    await ensureSession("optional", real2.publicKey);
    expect(getSession()?.hostPublicKey).toBe(real2.publicKey);
    expect(isHostKeyPinBroken()).toBe(false);
    expect(getCachedHostPublicKey()).toBe(real2.publicKey);
  });

  it("required mode with no session never fetches or connects in plaintext", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(ensureSession("required")).rejects.toBeInstanceOf(TransportNeedsQrError);
    await expect(encryptedFetch("GET", "/api/channels")).rejects.toThrow(/encrypted session/);
    expect(() => wsUrl("ws://x/ws")).toThrow(/encrypted session/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a just-scanned pin survives a localStorage failure for this load (no plaintext fallback)", async () => {
    const host = createTransportIdentity();
    window.location.hash = `#k=${host.publicKey}`;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("handshake dropped");
        }),
      );
      await expect(ensureSession("optional", host.publicKey)).rejects.toThrow("handshake dropped");
      expect(getCachedHostPublicKey()).toBe(host.publicKey); // in-memory pin
      expect(mayFallBackToPlaintext("optional")).toBe(false);
    } finally {
      setItem.mockRestore();
    }
  });

  describe("captureJoinKey (the wipe gate reads this, not the stripped hash)", () => {
    afterEach(() => {
      delete (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey;
    });

    it("records that a #k= key arrived at start-up, pins it and strips the fragment", () => {
      const host = createTransportIdentity();
      window.location.hash = `#k=${host.publicKey}`;
      expect(joinKeyPresentAtStartup()).toBe(false);

      captureJoinKey();

      expect(joinKeyPresentAtStartup()).toBe(true);
      expect(window.location.hash).toBe("");
      expect(getCachedHostPublicKey()).toBe(host.publicKey);
    });

    it("stays false with no fragment, or a fragment that is not a join key", () => {
      captureJoinKey();
      expect(joinKeyPresentAtStartup()).toBe(false);

      window.location.hash = "#x=abc";
      captureJoinKey();
      expect(joinKeyPresentAtStartup()).toBe(false);
      expect(getCachedHostPublicKey()).toBeUndefined();
      expect(window.location.hash).toBe("#x=abc");
    });

    it("counts a #k= that differs from the held pin (parked, never silently adopted) as a scan", () => {
      const pinned = createTransportIdentity();
      const scanned = createTransportIdentity();
      localStorage.setItem(`loam.transportHostKey.${window.location.origin}`, pinned.publicKey);
      window.location.hash = `#k=${scanned.publicKey}`;

      captureJoinKey();

      expect(joinKeyPresentAtStartup()).toBe(true);
      expect(getCachedHostPublicKey()).toBe(pinned.publicKey);
      expect(window.location.hash).toBe("");
    });

    it("counts the Android launcher's injected key as the host's own rejoin", () => {
      const host = createTransportIdentity();
      (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = host.publicKey;

      captureJoinKey();

      expect(joinKeyPresentAtStartup()).toBe(true);
      expect(getCachedHostPublicKey()).toBe(host.publicKey);
    });

    it("ignores a non-string launcher value (DOM clobbering)", () => {
      (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = { toString: () => "x" };
      captureJoinKey();
      expect(joinKeyPresentAtStartup()).toBe(false);
    });

    it("is cleared by the test reset", () => {
      window.location.hash = `#k=${createTransportIdentity().publicKey}`;
      captureJoinKey();
      resetTransportStateForTests();
      expect(joinKeyPresentAtStartup()).toBe(false);
    });
  });
});

describe("the handshake and the identity resume give up after the usual time limit", () => {
  /** What a real fetch does with a request the node never answers: wait, and fail once its signal aborts. */
  function hangUntilAborted(init?: RequestInit): Promise<Response> {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("signal is aborted without reason", "AbortError")));
    });
  }

  /** How a call ended, or "pending". */
  function track(promise: Promise<unknown>): { outcome: string } {
    const state = { outcome: "pending" };
    promise.then(
      () => (state.outcome = "resolved"),
      (error: unknown) => (state.outcome = (error as { name?: string }).name ?? "rejected"),
    );
    return state;
  }

  beforeEach(() => {
    resetTransportStateForTests();
    localStorage.clear();
    window.location.hash = "";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.location.hash = "";
  });

  it("a handshake the node never answers fails as a network error after 10 seconds", async () => {
    const host = createTransportIdentity();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => hangUntilAborted(init)));

    const call = track(ensureSession("optional", host.publicKey));
    await vi.advanceTimersByTimeAsync(9_900);
    expect(call.outcome).toBe("pending");
    await vi.advanceTimersByTimeAsync(200);
    expect(call.outcome).toBe("AbortError");
  });

  it("a resume the node never answers fails as a network error after 10 seconds", async () => {
    const host = createTransportIdentity();
    window.location.hash = `#k=${host.publicKey}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/transport/handshake") {
          return new Response(JSON.stringify(handshakeResponseBody(host.secretKey, host.publicKey, String(init?.body)).json), { status: 200 });
        }
        return hangUntilAborted(init);
      }),
    );
    await ensureSession("required", host.publicKey);

    const call = track(resumeIdentity());
    await vi.advanceTimersByTimeAsync(9_900);
    expect(call.outcome).toBe("pending");
    await vi.advanceTimersByTimeAsync(200);
    expect(call.outcome).toBe("AbortError");
  });

  /** An answer whose headers arrive but whose body never does, until the request's signal aborts. */
  function stalledBody(init: RequestInit | undefined, headers: Record<string, string> = {}): Response {
    return { ok: true, status: 200, headers: new Headers(headers), json: () => hangUntilAborted(init) } as unknown as Response;
  }

  it("a handshake whose body stalls after the headers fails as a network error, not a bad answer", async () => {
    const host = createTransportIdentity();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => stalledBody(init)));

    const call = track(ensureSession("optional", host.publicKey));
    await vi.advanceTimersByTimeAsync(10_100);
    expect(call.outcome).toBe("AbortError");
  });

  it("a resume whose body stalls after the headers fails as a network error and keeps the identity token", async () => {
    const host = createTransportIdentity();
    window.location.hash = `#k=${host.publicKey}`;
    seedTokenRecord(host.publicKey, "a-stored-identity-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/transport/handshake") {
          return new Response(JSON.stringify(handshakeResponseBody(host.secretKey, host.publicKey, String(init?.body)).json), { status: 200 });
        }
        return stalledBody(init, { "x-loam-enc": "1" });
      }),
    );
    await ensureSession("required", host.publicKey);

    const call = track(resumeIdentity());
    await vi.advanceTimersByTimeAsync(10_100);
    expect(call.outcome).toBe("AbortError");
    expect(storedTokenRecord()).toEqual({ k: host.publicKey, t: "a-stored-identity-token" });
    expect(isHostKeyPinBroken()).toBe(false);
  });

  it("a handshake answer that isn't JSON is still a bad answer", async () => {
    const host = createTransportIdentity();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 200 })));

    await expect(ensureSession("optional", host.publicKey)).rejects.toThrow("invalid response");
  });
});
