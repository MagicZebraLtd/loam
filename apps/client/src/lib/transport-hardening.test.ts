import { createTransportIdentity, openTransport, sealTransport, transportServerAccept } from "@loam/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openTunnelRequest, tunnelDescriptorReply } from "../test-support/tunnel";
import {
  captureJoinKey,
  clearCachedHostPublicKey,
  clearStoredIdentityToken,
  encryptedFetch,
  bindSessionForTests,
  ensureSession,
  getCachedHostPublicKey,
  getHostKeyMismatch,
  getImageTransportMode,
  getPendingHostKeyChange,
  getSession,
  handleWsFrame,
  isHostKeyPinBroken,
  joinKeyPresentAtStartup,
  mayFallBackToPlaintext,
  reestablishSession,
  resetTransportStateForTests,
  subscribeImageTransportChanged,
  resumeIdentity,
  SessionMissingError,
  setMintSuppressed,
  snapshotForWipe,
  subscribeSessionReplaced,
  TransportNeedsQrError,
  wipeServerCredentials,
  wsUrl,
} from "./transport";

// Review 2026-11-18: a pinned client before its session exists, sockets that outlive their session, the
// socket challenge's freshness, gaps in the frame sequence, key spellings, and the device wipe's revocation.

const PIN_KEY = (): string => `loam.transportHostKey.${window.location.origin}`;
const PIN_BROKEN_KEY = (): string => `loam.transportPinBroken.${window.location.origin}`;
const TOKEN_KEY = (): string => `loam.identityToken.v2.${window.location.origin}`;
const WS_CHALLENGE_AAD = "loam.ws.challenge.v1";
const WS_PROOF_AAD = "loam.ws.proof.v1";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

type Host = ReturnType<typeof createTransportIdentity>;

/** A handshake reply as `host`, naming `advertised` as the host key (the real key unless a test says otherwise). */
function handshakeReply(host: Host, init: RequestInit, advertised = host.publicKey): { response: Response; sessionKey: string } {
  const { clientEphemeralPublic } = JSON.parse(init.body as string) as { clientEphemeralPublic: string };
  const accepted = transportServerAccept({ hostSecret: host.secretKey, clientEphemeralPublic });
  return {
    sessionKey: accepted.sessionKey,
    response: new Response(
      JSON.stringify({ sessionId: "sess", hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: advertised }),
      { status: 200 },
    ),
  };
}

/** A fetch stub that answers only handshakes, as `host`. */
function handshakeOnly(host: Host) {
  return vi.fn(async (_url: string, init: RequestInit) => handshakeReply(host, init).response);
}

/** Another spelling of the same 32-byte key: the last character's two unused low bits set. */
function respelled(key: string): string {
  return key.slice(0, 42) + BASE64URL[BASE64URL.indexOf(key[42]!) | 1];
}

/** The `cn` a `wsUrl` result carries. */
function clientNonceOf(url: string): string | null {
  return new URLSearchParams(url.split("?")[1] ?? "").get("cn");
}

/** The server's challenge for one socket, sealed under the session key. */
function challengeFor(key: string, connectionId: string, cn: string | null | undefined): string {
  return sealTransport(key, JSON.stringify({ type: "challenge", connectionId, nonce: "n-" + connectionId, ...(cn ? { cn } : {}) }), WS_CHALLENGE_AAD);
}

/** One sealed application frame for `connectionId`. */
function frameFor(key: string, connectionId: string, q: number, f: string): string {
  return sealTransport(key, JSON.stringify({ q, f }), `loam.ws.frame.v1 ${connectionId}`);
}

beforeEach(() => {
  resetTransportStateForTests();
  localStorage.clear();
  window.location.hash = "";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey;
  localStorage.clear();
  window.location.hash = "";
});

describe("a pinned client never sends or accepts plaintext before its session exists", () => {
  it("a stored pin refuses a POST before the first ensureSession, and nothing reaches fetch", async () => {
    localStorage.setItem(PIN_KEY(), createTransportIdentity().publicKey);
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(encryptedFetch("POST", "/api/messages", { body: "typed before the node answered" })).rejects.toThrow(
      /encrypted session/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a stored pin refuses a plaintext socket and a plaintext frame", () => {
    localStorage.setItem(PIN_KEY(), createTransportIdentity().publicKey);

    expect(() => wsUrl("ws://x/ws")).toThrow(/encrypted session/);
    expect(handleWsFrame('{"type":"wipe"}')).toEqual({});
  });

  it("the launcher's injected key alone is enough to refuse plaintext", async () => {
    (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = createTransportIdentity().publicKey;
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(encryptedFetch("POST", "/api/typing", { channelId: "general" })).rejects.toThrow(/encrypted session/);
    expect(() => wsUrl("ws://x/ws")).toThrow(/encrypted session/);
    expect(handleWsFrame('{"type":"wipe"}')).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
    // The two checks that already looked at the pin use the same rule.
    expect(mayFallBackToPlaintext("optional")).toBe(false);
    expect(getImageTransportMode()).toBe("pending");
  });

  it("with no pin and no launcher key an unpinned client still talks plaintext before boot (optional and off nodes)", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await encryptedFetch("POST", "/api/messages", { body: "hi" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(wsUrl("ws://x/ws")).toBe("ws://x/ws");
    expect(handleWsFrame('{"type":"ping"}')).toEqual({ payload: '{"type":"ping"}' });
  });
});

describe("a pin that can't be read is not taken for no pin", () => {
  /** Make every `localStorage.getItem` throw, as a browser that blocks site data part-way through a load. */
  function unreadableStorage(): void {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
  }

  it("before any session, an application fetch and a socket refuse; the bootstrap and the handshake still go out", async () => {
    localStorage.setItem(PIN_KEY(), createTransportIdentity().publicKey);
    unreadableStorage();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(encryptedFetch("POST", "/api/messages", { body: "typed before the node answered" })).rejects.toThrow(/encrypted session/);
    expect(() => wsUrl("ws://x/ws")).toThrow(/encrypted session/);
    expect(handleWsFrame('{"type":"wipe"}')).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mayFallBackToPlaintext("optional")).toBe(false);

    // The handshake, like the public bootstrap, is a plain fetch the refusal never stops.
    const host = createTransportIdentity();
    vi.stubGlobal("fetch", handshakeOnly(host));
    await ensureSession("optional", host.publicKey);
    expect(getSession()?.hostPublicKey).toBe(host.publicKey);
  });

  it("once ensureSession has finished, its outcome decides: a node that offers no session leaves plaintext", async () => {
    unreadableStorage();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(() => wsUrl("ws://x/ws")).toThrow(/encrypted session/);

    await ensureSession("off");
    await encryptedFetch("POST", "/api/messages", { body: "hi" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(wsUrl("ws://x/ws")).toBe("ws://x/ws");
  });

  it("once ensureSession has finished, a node that requires a key this device can't read raises the rescan gate", async () => {
    unreadableStorage();
    await expect(ensureSession("required")).rejects.toBeInstanceOf(TransportNeedsQrError);
    expect(() => wsUrl("ws://x/ws")).toThrow(/encrypted session/);
  });

  it("a handshake that fails settles nothing: the plaintext fallback stays shut until a session is made", async () => {
    unreadableStorage();
    // Someone on the path can fail a handshake at will; that must not buy plaintext from a device that may be pinned.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const host = createTransportIdentity();
    await expect(ensureSession("optional", host.publicKey)).rejects.toThrow();
    expect(mayFallBackToPlaintext("optional")).toBe(false);
    await expect(encryptedFetch("POST", "/api/messages", { body: "hi" })).rejects.toThrow(/encrypted session/);

    vi.stubGlobal("fetch", handshakeOnly(host));
    await ensureSession("optional", host.publicKey);
    expect(getSession()?.hostPublicKey).toBe(host.publicKey);
  });
});

describe("a socket opened under a session never takes a plaintext frame", () => {
  it("a forged handshake that breaks the pin, then a resync: the socket owner is told and a plaintext wipe frame is ignored", async () => {
    const real = createTransportIdentity();
    const impostor = createTransportIdentity();
    localStorage.setItem(PIN_KEY(), real.publicKey);
    let handshakes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakes += 1;
          return handshakeReply(handshakes === 1 ? real : impostor, init).response;
        }
        return new Response(null, { status: 401 }); // a forged, unsealed 401
      }),
    );

    await ensureSession("optional", real.publicKey);
    bindSessionForTests();
    expect(wsUrl("ws://x/ws")).toContain("enc=");
    const replaced = vi.fn();
    subscribeSessionReplaced(replaced);

    // The forged 401 makes the client re-handshake; the forged handshake names another key and breaks the pin.
    await expect(encryptedFetch("GET", "/api/channels")).rejects.toThrow();
    expect(isHostKeyPinBroken()).toBe(true);

    // The next resync drops the session and gates on a rescan.
    await expect(ensureSession("optional", real.publicKey)).rejects.toBeInstanceOf(TransportNeedsQrError);
    expect(getSession()).toBeUndefined();
    expect(replaced).toHaveBeenCalled();
    expect(handleWsFrame('{"type":"wipe"}')).toEqual({});
  });

  it("an unpinned socket opened sealed takes no plaintext frame after the advertised mode drops the session", async () => {
    const host = createTransportIdentity();
    vi.stubGlobal("fetch", handshakeOnly(host));

    await ensureSession("optional", host.publicKey);
    expect(wsUrl("ws://x/ws")).toContain("enc=");
    const replaced = vi.fn();
    subscribeSessionReplaced(replaced);

    // A plaintext bootstrap (attacker-mutable) now says `off`.
    await ensureSession("off");
    expect(getSession()).toBeUndefined();
    expect(replaced).toHaveBeenCalledTimes(1);
    expect(handleWsFrame('{"type":"wipe"}')).toEqual({});

    // A socket opened in the clear from here on is a plaintext socket, and passes its frames through.
    expect(wsUrl("ws://x/ws")).toBe("ws://x/ws");
    expect(handleWsFrame('{"type":"ping"}')).toEqual({ payload: '{"type":"ping"}' });
  });

  it("dropping a session that was never there tells nobody (an off node's resync must not close its plaintext socket)", async () => {
    const replaced = vi.fn();
    subscribeSessionReplaced(replaced);
    await ensureSession("off");
    await ensureSession("optional");
    expect(replaced).not.toHaveBeenCalled();
  });
});

describe("a new socket proves it is new", () => {
  async function liveSessionKey(): Promise<string> {
    const host = createTransportIdentity();
    vi.stubGlobal("fetch", handshakeOnly(host));
    await ensureSession("optional", host.publicKey);
    return getSession()!.key;
  }

  it("every socket URL carries its own random cn of at least 22 base64url characters", async () => {
    await liveSessionKey();
    const first = clientNonceOf(wsUrl("ws://x/ws"));
    const second = clientNonceOf(wsUrl("ws://x/ws"));
    expect(first).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect(second).not.toBe(first);
  });

  it("the first socket's challenge replayed onto a second socket of the same session gets no proof", async () => {
    const key = await liveSessionKey();
    const firstNonce = clientNonceOf(wsUrl("ws://x/ws"));
    const firstChallenge = challengeFor(key, "conn-1", firstNonce);
    expect(handleWsFrame(firstChallenge).proof).toBeDefined();

    // A new socket: someone on the path ends it and replays the previous connection's challenge.
    wsUrl("ws://x/ws");
    expect(handleWsFrame(firstChallenge)).toEqual({});
    // ...and the first connection's frames don't open either, since nothing was confirmed.
    expect(handleWsFrame(frameFor(key, "conn-1", 1, '{"type":"ping"}'))).toEqual({});
  });

  it("a challenge that names no cn, or another one, gets no proof; the one this socket sent does", async () => {
    const key = await liveSessionKey();
    const nonce = clientNonceOf(wsUrl("ws://x/ws"));
    expect(handleWsFrame(challengeFor(key, "conn-1", undefined))).toEqual({});
    expect(handleWsFrame(challengeFor(key, "conn-1", "A".repeat(22)))).toEqual({});

    const answered = handleWsFrame(challengeFor(key, "conn-1", nonce));
    expect(JSON.parse(openTransport(key, answered.proof!, WS_PROOF_AAD)!)).toEqual({
      type: "proof",
      connectionId: "conn-1",
      nonce: "n-conn-1",
    });
  });
});

describe("a missing frame is noticed", () => {
  it("frames 1, 2 then 4: the third reports the gap and yields no payload, and nothing more is taken on that socket", async () => {
    const host = createTransportIdentity();
    vi.stubGlobal("fetch", handshakeOnly(host));
    await ensureSession("optional", host.publicKey);
    const key = getSession()!.key;
    const nonce = clientNonceOf(wsUrl("ws://x/ws"));
    expect(handleWsFrame(challengeFor(key, "conn-1", nonce)).proof).toBeDefined();

    expect(handleWsFrame(frameFor(key, "conn-1", 1, "one"))).toEqual({ payload: "one" });
    expect(handleWsFrame(frameFor(key, "conn-1", 2, "two"))).toEqual({ payload: "two" });
    expect(handleWsFrame(frameFor(key, "conn-1", 4, "four"))).toEqual({ gap: true });
    // The skipped frame turning up late is not applied either: the socket is finished.
    expect(handleWsFrame(frameFor(key, "conn-1", 3, "three"))).toEqual({});
    // A replay is still just ignored, not a gap.
    const next = clientNonceOf(wsUrl("ws://x/ws"));
    expect(handleWsFrame(challengeFor(key, "conn-2", next)).proof).toBeDefined();
    const first = frameFor(key, "conn-2", 1, "one");
    expect(handleWsFrame(first)).toEqual({ payload: "one" });
    expect(handleWsFrame(first)).toEqual({});
  });
});

describe("one key has one spelling", () => {
  it("a handshake answer that spells the pinned key differently is the same key: the pin holds", async () => {
    const host = createTransportIdentity();
    localStorage.setItem(PIN_KEY(), host.publicKey);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => handshakeReply(host, init, `${host.publicKey}=`).response),
    );

    await ensureSession("optional", host.publicKey);
    expect(getSession()?.hostPublicKey).toBe(host.publicKey);
    expect(isHostKeyPinBroken()).toBe(false);
  });

  it("a #k= that respells the pinned key is a quiet rescan of the same key, even with the pin broken", async () => {
    const host = createTransportIdentity();
    localStorage.setItem(PIN_KEY(), host.publicKey);
    localStorage.setItem(PIN_BROKEN_KEY(), "1");
    window.location.hash = `#k=${respelled(host.publicKey)}`;
    vi.stubGlobal("fetch", handshakeOnly(host));

    captureJoinKey();
    await ensureSession("optional", host.publicKey);
    expect(getPendingHostKeyChange()).toBeUndefined();
    expect(isHostKeyPinBroken()).toBe(false);
    expect(getCachedHostPublicKey()).toBe(host.publicKey);
    expect(getSession()?.hostPublicKey).toBe(host.publicKey);
  });

  it("an advertised key spelled differently is not a mismatch, and the launcher's key is stored in its one spelling", async () => {
    const host = createTransportIdentity();
    (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = respelled(host.publicKey);
    vi.stubGlobal("fetch", handshakeOnly(host));

    captureJoinKey();
    expect(getCachedHostPublicKey()).toBe(host.publicKey);
    await ensureSession("optional", `${host.publicKey}=`);
    expect(getHostKeyMismatch()).toBe(false);
    expect(getSession()?.hostPublicKey).toBe(host.publicKey);
  });

  it("a #k= or launcher value that is not 32 bytes is ignored as if absent", () => {
    const short = createTransportIdentity().publicKey.slice(0, 42); // 31 bytes
    window.location.hash = `#k=${short}`;
    captureJoinKey();
    expect(getCachedHostPublicKey()).toBeUndefined();
    expect(joinKeyPresentAtStartup()).toBe(false);

    resetTransportStateForTests();
    (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = short;
    captureJoinKey();
    expect(getCachedHostPublicKey()).toBeUndefined();
    expect(joinKeyPresentAtStartup()).toBe(false);
  });
});

describe("a resume answer for a session that was replaced meanwhile touches no stored identity", () => {
  /**
   * A node whose key can change (`node.host`). Handshakes answer as the current host; the first session's
   * resume is held until `node.answerFirstResume(status)` seals the answer under that session's key: a 200
   * carrying `token-a`, or a 401 refusing the token presented. Every later resume is counted and refused.
   */
  function heldResumeNode(initial: Host) {
    const sessionKeys = new Map<string, string>();
    let handshakes = 0;
    let release: ((status: 200 | 401) => void) | undefined;
    const node = {
      host: initial,
      laterResumes: 0,
      firstResumeHeld: () => release !== undefined,
      answerFirstResume: (status: 200 | 401) => release?.(status),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakes += 1;
          const { clientEphemeralPublic } = JSON.parse(init.body as string) as { clientEphemeralPublic: string };
          const accepted = transportServerAccept({ hostSecret: node.host.secretKey, clientEphemeralPublic });
          const id = `sess-${handshakes}`;
          sessionKeys.set(id, accepted.sessionKey);
          return new Response(JSON.stringify({ sessionId: id, hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: node.host.publicKey }));
        }
        const sessionId = (init.headers as Record<string, string>)["x-loam-enc"]!;
        if (url !== "/api/session/resume" || sessionId !== "sess-1" || release !== undefined) {
          node.laterResumes += 1;
          return new Response(null, { status: 500 });
        }
        const key = sessionKeys.get(sessionId)!;
        const { s } = JSON.parse(openTransport(key, (JSON.parse(init.body as string) as { enc: string }).enc, "POST /api/session/resume")!) as { s: number };
        const status = await new Promise<200 | 401>((resolve) => {
          release = resolve;
        });
        const reply = status === 200 ? { s, m: "POST", p: "/api/session/resume", currentUser: { id: "user.a" }, token: "token-a" } : { error: "Unknown identity" };
        const aad = `loam.transport.response.v2 ${JSON.stringify(["POST", "/api/session/resume", s, status])}`;
        return new Response(JSON.stringify({ enc: sealTransport(key, JSON.stringify(reply), aad) }), { status, headers: { "x-loam-enc": "1" } });
      }),
    );
    return node;
  }

  for (const status of [200, 401] as const) {
    it(`a ${status} for the old session leaves the new host's record as it was`, async () => {
      const a = createTransportIdentity();
      const b = createTransportIdentity();
      const node = heldResumeNode(a);
      window.location.hash = `#k=${a.publicKey}`;
      captureJoinKey();
      await ensureSession("required", a.publicKey);
      localStorage.setItem(TOKEN_KEY(), JSON.stringify({ k: a.publicKey, t: "token-a-old" }));
      const resuming = resumeIdentity();
      await vi.waitFor(() => expect(node.firstResumeHeld()).toBe(true));

      // Meanwhile the host's WebView adopts another key, and the new host's identity is stored.
      node.host = b;
      (window as { __loamHostTransportKey?: unknown }).__loamHostTransportKey = b.publicKey;
      captureJoinKey();
      await ensureSession("required");
      expect(getSession()?.hostPublicKey).toBe(b.publicKey);
      const newRecord = JSON.stringify({ k: b.publicKey, t: "token-b" });
      localStorage.setItem(TOKEN_KEY(), newRecord);

      node.answerFirstResume(status);
      if (status === 200) {
        await resuming;
      } else {
        await expect(resuming).rejects.toThrow();
      }

      expect(localStorage.getItem(TOKEN_KEY())).toBe(newRecord);
      // No tokenless mint was tried over the old session.
      expect(node.laterResumes).toBe(0);
    });
  }
});

describe("a device wipe can still revoke its token", () => {
  it("a QR-pinned client whose session died: a fresh handshake, the sealed logout, and nothing of the pin or token left", async () => {
    const host = createTransportIdentity();
    window.location.hash = `#k=${host.publicKey}`;
    const sessionKeys = new Map<string, string>();
    // The identity token each session was bound with. Only the first session mints (`token-1`); every later
    // resume must present that token, so the logout below can only land on the original identity.
    const boundTokens = new Map<string, string>();
    let handshakes = 0;
    const logouts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const sessionId = (init.headers as Record<string, string> | undefined)?.["x-loam-enc"];
        if (url === "/api/transport/handshake") {
          handshakes += 1;
          const { clientEphemeralPublic } = JSON.parse(init.body as string) as { clientEphemeralPublic: string };
          const accepted = transportServerAccept({ hostSecret: host.secretKey, clientEphemeralPublic });
          const id = `sess-${handshakes}`;
          sessionKeys.set(id, accepted.sessionKey);
          return new Response(JSON.stringify({ sessionId: id, hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }));
        }
        const key = sessionId ? sessionKeys.get(sessionId) : undefined;
        if (!key) {
          return new Response(null, { status: url === "/api/session/end" ? 200 : 401 });
        }
        const enc = (JSON.parse(init.body as string) as { enc: string }).enc;
        if (url === "/api/session/resume") {
          const { s, b } = JSON.parse(openTransport(key, enc, "POST /api/session/resume")!) as { s: number; b: { token?: string } };
          const token = sessionId === "sess-1" && b.token === undefined ? "token-1" : b.token;
          const status = token === "token-1" ? 200 : 401;
          const reply = status === 200 ? { s, m: "POST", p: "/api/session/resume", currentUser: { id: "user.me" }, token } : { error: "Unknown identity" };
          if (status === 200) {
            boundTokens.set(sessionId!, "token-1");
          }
          return new Response(JSON.stringify({ enc: sealTransport(key, JSON.stringify(reply), `loam.transport.response.v2 ${JSON.stringify(["POST", "/api/session/resume", s, status])}`) }), {
            status,
            headers: { "x-loam-enc": "1" },
          });
        }
        if (url === "/api/session/logout") {
          expect(openTransport(key, enc, "POST /api/session/logout")).not.toBeNull();
          if (boundTokens.get(sessionId!) !== "token-1") {
            return new Response(null, { status: 401 });
          }
          logouts.push(sessionId!);
          return new Response(JSON.stringify({ enc: sealTransport(key, JSON.stringify({ ok: true }), "POST /api/session/logout") }), {
            headers: { "x-loam-enc": "1" },
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    captureJoinKey();
    await ensureSession("required", host.publicKey);
    await resumeIdentity();
    expect(localStorage.getItem(TOKEN_KEY())).not.toBeNull();
    // The node forgets this session (a restart, the TTL): the next sealed request is refused unsealed.
    sessionKeys.delete("sess-1");

    // What `purgeLocalData` does for a device wipe, in its order: snapshot, then erase local state at once,
    // then revoke on the node.
    snapshotForWipe();
    setMintSuppressed(true);
    clearStoredIdentityToken();
    clearCachedHostPublicKey();
    await wipeServerCredentials(2_000);

    expect(handshakes).toBe(2);
    expect(logouts).toEqual(["sess-2"]);
    expect(localStorage.getItem(PIN_KEY())).toBeNull();
    expect(localStorage.getItem(PIN_BROKEN_KEY())).toBeNull();
    expect(localStorage.getItem(TOKEN_KEY())).toBeNull();
    expect(getCachedHostPublicKey()).toBeUndefined();
  });

  it("the wipe's handshake against a node holding another key leaves no broken-pin marker behind", async () => {
    const host = createTransportIdentity();
    const rotated = createTransportIdentity();
    window.location.hash = `#k=${host.publicKey}`;
    let handshakes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === "/api/transport/handshake") {
          handshakes += 1;
          return handshakeReply(handshakes === 1 ? host : rotated, init).response;
        }
        if (url === "/api/session/resume") {
          return new Response(null, { status: 500 });
        }
        return new Response(null, { status: 401 });
      }),
    );

    captureJoinKey();
    await ensureSession("required", host.publicKey);
    localStorage.setItem(TOKEN_KEY(), JSON.stringify({ k: host.publicKey, t: "token-1" }));
    snapshotForWipe();
    setMintSuppressed(true);
    clearStoredIdentityToken();
    clearCachedHostPublicKey();
    await wipeServerCredentials(2_000);

    expect(handshakes).toBe(2);
    expect(localStorage.getItem(PIN_KEY())).toBeNull();
    expect(localStorage.getItem(PIN_BROKEN_KEY())).toBeNull();
    expect(localStorage.getItem(TOKEN_KEY())).toBeNull();
  });
});

// Sweep 2026-12-05: a session not yet tied to the member carries no request and no socket.

const RESUME_AAD = "POST /api/session/resume";

function responseAad(method: string, url: string, seq: number, status: number): string {
  return `loam.transport.response.v2 ${JSON.stringify([method, url, seq, status])}`;
}

/**
 * A fake node on an `optional` network as it behaved up to 0.8.0: a tunnel request on a session that has
 * resumed runs as that session's member; one on a session that has NOT resumed ran as a person minted for
 * that one request, with an empty history. (The node now refuses such a request: apps/server
 * tunnel-identity.test.ts. This file pins that the client never sends one.)
 */
function fakeOptionalNode(host: ReturnType<typeof createTransportIdentity>) {
  const sessions = new Map<string, { key: string; boundUser?: string }>();
  const node = {
    resumeAnswers: true,
    /** Who each tunnelled request ran as. */
    ranAs: [] as { path: string; as: string }[],
    fetch: vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url === "/api/transport/handshake") {
        const accepted = transportServerAccept({
          hostSecret: host.secretKey,
          clientEphemeralPublic: (JSON.parse(String(init?.body)) as { clientEphemeralPublic: string }).clientEphemeralPublic,
        });
        const sessionId = `sess-${sessions.size + 1}`;
        sessions.set(sessionId, { key: accepted.sessionKey });
        return new Response(
          JSON.stringify({ sessionId, hostEphemeralPublic: accepted.hostEphemeralPublic, hostPublicKey: host.publicKey }),
          { status: 200 },
        );
      }
      const session = sessions.get(headers["x-loam-enc"]!)!;
      if (url === "/api/session/resume") {
        if (!node.resumeAnswers) {
          // The phone stepped out of range: the request hangs until the client's own time limit cuts it.
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          });
        }
        const opened = openTransport(session.key, (JSON.parse(String(init?.body)) as { enc: string }).enc, RESUME_AAD);
        const envelope = JSON.parse(opened!) as { s: number };
        session.boundUser = "user.member";
        const body = { s: envelope.s, m: "POST", p: "/api/session/resume", currentUser: { id: "user.member" }, token: "tok" };
        return new Response(
          JSON.stringify({ enc: sealTransport(session.key, JSON.stringify(body), responseAad("POST", "/api/session/resume", envelope.s, 200)) }),
          { status: 200, headers: { "x-loam-enc": "1" } },
        );
      }
      // The tunnel.
      const envelope = openTunnelRequest(session.key, init)!;
      const as = session.boundUser ?? "a new anonymous identity";
      node.ranAs.push({ path: envelope.b.p, as });
      // The member's DM history for the member; nothing for a stranger.
      const history = session.boundUser ? [{ id: "msg.1" }] : [];
      return tunnelDescriptorReply(session.key, envelope, { status: 200, bodyB64: btoa(JSON.stringify(history)) });
    }),
  };
  return node;
}

describe("a reconnect whose handshake lands but whose resume does not", () => {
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

  /** A member who joined by QR on a default (`optional`) network, with one DM in their history. */
  async function joinedMember(): Promise<ReturnType<typeof fakeOptionalNode>> {
    const host = createTransportIdentity();
    const node = fakeOptionalNode(host);
    vi.stubGlobal("fetch", node.fetch);
    window.location.hash = `#k=${host.publicKey}`;
    await ensureSession("optional", host.publicKey);
    await resumeIdentity();
    expect(getSession()?.bound).toBe(true);
    const before = await encryptedFetch("GET", "/api/dms/user.friend");
    expect(await before.json()).toEqual([{ id: "msg.1" }]);
    return node;
  }

  it("sends nothing on the session the node knows as nobody, during the resume or after it fails", async () => {
    const node = await joinedMember();

    // The socket dropped; the reconnect re-handshakes, then its resume gets no answer.
    node.resumeAnswers = false;
    const reconnect = reestablishSession();
    await vi.advanceTimersByTimeAsync(50);
    expect(getSession()?.sessionId).toBe("sess-2");
    expect(getSession()?.bound).toBe(false);

    // The member taps a conversation while the resume is out: the request waits for the reconnect.
    const during = encryptedFetch("GET", "/api/dms/user.friend");
    const duringOutcome = during.then(
      () => "answered",
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await reconnect).toBe(false);
    expect(await duringOutcome).toBeInstanceOf(SessionMissingError);

    // The reconnect failed and left the unbound session in place: requests and sockets are refused here,
    // before anything reaches the node.
    expect(getSession()?.bound).toBe(false);
    await expect(encryptedFetch("POST", "/api/typing", { recipientUserId: "user.friend" })).rejects.toBeInstanceOf(SessionMissingError);
    await expect(encryptedFetch("GET", "/api/dms")).rejects.toBeInstanceOf(SessionMissingError);
    expect(() => wsUrl("ws://node/ws")).toThrow(SessionMissingError);

    // Only the request made while the member was bound ever went out.
    expect(node.ranAs).toEqual([{ path: "/api/dms/user.friend", as: "user.member" }]);
  });

  it("tells mounted images to try again once the session is bound, since a fetch before that was refused", async () => {
    const host = createTransportIdentity();
    const node = fakeOptionalNode(host);
    vi.stubGlobal("fetch", node.fetch);
    window.location.hash = `#k=${host.publicKey}`;
    await ensureSession("optional", host.publicKey);
    const told = vi.fn();
    const unsubscribe = subscribeImageTransportChanged(told);
    try {
      await resumeIdentity();
      expect(told).toHaveBeenCalledTimes(1);
      // A second resume on the same bound session changes nothing, so it tells nobody.
      await resumeIdentity();
      expect(told).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("answers a request made during the resume as the member once the resume lands", async () => {
    const node = await joinedMember();

    // This reconnect's resume is slow, not lost.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const answer = node.fetch.getMockImplementation()!;
    node.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/session/resume") {
        await held;
      }
      return answer(url, init);
    });

    const reconnect = reestablishSession();
    await vi.advanceTimersByTimeAsync(50);
    expect(getSession()?.bound).toBe(false);
    const during = encryptedFetch("GET", "/api/dms/user.friend");
    await vi.advanceTimersByTimeAsync(50);
    expect(node.ranAs).toHaveLength(1);

    release();
    expect(await reconnect).toBe(true);
    expect(await (await during).json()).toEqual([{ id: "msg.1" }]);
    expect(node.ranAs).toEqual([
      { path: "/api/dms/user.friend", as: "user.member" },
      { path: "/api/dms/user.friend", as: "user.member" },
    ]);
    // And the socket opens under the bound session.
    expect(wsUrl("ws://node/ws")).toContain(`enc=${getSession()?.sessionId}`);
  });

  it("a send whose own time limit runs out stops waiting for the reconnect, and the reconnect still binds", async () => {
    const node = await joinedMember();

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const answer = node.fetch.getMockImplementation()!;
    node.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/session/resume") {
        await held;
      }
      return answer(url, init);
    });

    const reconnect = reestablishSession();
    await vi.advanceTimersByTimeAsync(50);
    expect(getSession()?.bound).toBe(false);

    // The send gives up after its own 10 s, as `sendMessage` does, while the resume is still out.
    const controller = new AbortController();
    const send = encryptedFetch("POST", "/api/messages", { body: "hi" }, { signal: controller.signal });
    let sendOutcome: unknown = "still waiting";
    void send.then(
      () => (sendOutcome = "answered"),
      (error: unknown) => (sendOutcome = error),
    );
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendOutcome).toMatchObject({ name: "AbortError" });
    // Nothing of the send reached the node.
    expect(node.ranAs).toEqual([{ path: "/api/dms/user.friend", as: "user.member" }]);

    // An already aborted signal is refused at once too.
    await expect(encryptedFetch("POST", "/api/messages", { body: "again" }, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });

    // The shared reconnect was not cut short: it binds, and the next request goes out as the member.
    release();
    expect(await reconnect).toBe(true);
    expect(getSession()?.bound).toBe(true);
    expect(await (await encryptedFetch("GET", "/api/dms/user.friend")).json()).toEqual([{ id: "msg.1" }]);
    expect(node.ranAs).toEqual([
      { path: "/api/dms/user.friend", as: "user.member" },
      { path: "/api/dms/user.friend", as: "user.member" },
    ]);
  });
});
