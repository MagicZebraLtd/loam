// Who a tunnelled request runs as on a default (`optional`) node. A session that has resumed runs as its
// member. One that has not, and whose cookie names no session, runs as nobody: it used to run as a person
// minted for that one request, which is what a member's client was talking to after a reconnect whose
// handshake got through and whose resume did not.
import { openTransport } from "@loam/crypto";
import { MEMBER_RULES_VERSION } from "@loam/schema";
import { afterEach, describe, expect, it } from "vitest";

import type { LoamApp } from "./app.js";
import {
  makeApp,
  newSession,
  openTransport08,
  resumeIdentity,
  sealSeq,
  teardownApps,
  tunnelInner,
} from "./test-support/app-harness.js";

afterEach(teardownApps);

const TUNNEL_AAD = "POST /api/transport/tunnel";

/** A tunnel request that also carries a cookie, as a browser with one for this origin sends it. */
async function tunnelWithCookie(
  app: LoamApp,
  session: { sessionId: string; key: string },
  seq: number,
  cookie: string,
  inner: { m: string; p: string },
): Promise<{ outerStatus: number; status?: number; body?: string; setCookie: unknown }> {
  const res = await app.server.inject({
    method: "POST",
    url: "/api/transport/tunnel",
    headers: { "x-loam-enc": session.sessionId, "content-type": "application/json", cookie },
    payload: { enc: sealSeq(session.key, seq, TUNNEL_AAD, inner) },
  });
  if (res.statusCode !== 200) {
    return { outerStatus: res.statusCode, setCookie: res.headers["set-cookie"] };
  }
  const opened = openTransport(session.key, (res.json() as { enc: string }).enc, TUNNEL_AAD);
  const descriptor = JSON.parse(opened as string) as { status: number; bodyB64: string };
  return {
    outerStatus: 200,
    status: descriptor.status,
    body: Buffer.from(descriptor.bodyB64, "base64").toString("utf8"),
    setCookie: res.headers["set-cookie"],
  };
}

describe("a tunnelled request on a session that has not resumed (optional node)", () => {
  it("is refused and creates nobody, where it used to answer as a stranger with an empty history", async () => {
    // The shipped defaults: transport encryption optional, the member rules required.
    const app = await makeApp(undefined, { requireRulesAcceptance: true });
    const friend = await newSession(app);

    // The member joins by code: handshake, resume (their identity is made here), agree, DM a friend.
    const first = await openTransport08(app);
    const member = await resumeIdentity(app, first, 1);
    expect(member.status).toBe(200);
    expect((await tunnelInner(app, first, 2, { m: "POST", p: "/api/users/me/rules", body: { version: MEMBER_RULES_VERSION } })).status).toBe(200);
    const sent = await tunnelInner(app, first, 3, {
      m: "POST",
      p: "/api/messages",
      body: { type: "dm", recipientUserId: friend.userId, body: "see you at the gate" },
    });
    expect(sent.status).toBe(201);

    // A reconnect at the edge of range: a new handshake whose resume never arrived.
    const second = await openTransport08(app);
    const usersBefore = app.store.loadUsers().length;

    const history = await tunnelInner(app, second, 1, { m: "GET", p: `/api/dms/${friend.userId}` });
    expect(history.status).toBe(401);
    expect(history.body.length).toBe(0);
    const inbox = await tunnelInner(app, second, 2, { m: "GET", p: "/api/dms" });
    expect(inbox.status).toBe(401);
    const send = await tunnelInner(app, second, 3, {
      m: "POST",
      p: "/api/messages",
      body: { type: "dm", recipientUserId: friend.userId, body: "running late" },
    });
    expect(send.status).toBe(401);
    expect(app.store.loadUsers().length).toBe(usersBefore);

    // The resume lands: the same session now answers as the member, with their history.
    const resumed = await resumeIdentity(app, second, 4, member.token);
    expect(resumed.currentUser.id).toBe(member.currentUser.id);
    const mine = await tunnelInner(app, second, 5, { m: "GET", p: `/api/dms/${friend.userId}` });
    expect(mine.status).toBe(200);
    expect((JSON.parse(mine.body.toString()) as { body: string }[]).map((message) => message.body)).toEqual(["see you at the gate"]);
  });

  it("still runs as the person a cookie names, and refuses a cookie that names nobody without making one", async () => {
    const app = await makeApp();
    const typed = await newSession(app);
    const session = await openTransport08(app);
    const usersBefore = app.store.loadUsers().length;

    const asCookie = await tunnelWithCookie(app, session, 1, typed.cookie, { m: "GET", p: "/api/config" });
    expect(asCookie.status).toBe(200);
    expect((JSON.parse(asCookie.body as string) as { currentUser: { id: string } }).currentUser.id).toBe(typed.userId);

    const stale = await tunnelWithCookie(app, session, 2, "loam_session=not-a-session-this-node-knows", { m: "GET", p: "/api/config" });
    expect(stale.outerStatus).toBe(401);
    expect(stale.setCookie).toBeUndefined();
    expect(app.store.loadUsers().length).toBe(usersBefore);
  });
});
