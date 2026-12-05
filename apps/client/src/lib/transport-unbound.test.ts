import { createTransportIdentity, openTransport, sealTransport, transportServerAccept } from "@loam/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openTunnelRequest, tunnelDescriptorReply } from "../test-support/tunnel";
import {
  encryptedFetch,
  ensureSession,
  getSession,
  reestablishSession,
  resetTransportStateForTests,
  resumeIdentity,
  SessionMissingError,
  wsUrl,
} from "./transport";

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
});
