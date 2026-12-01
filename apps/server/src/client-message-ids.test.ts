import { describe, expect, it } from "vitest";
import {
  CLIENT_MESSAGE_ID_TTL_MS,
  MAX_CLIENT_MESSAGE_IDS,
  MAX_CLIENT_MESSAGE_IDS_PER_AUTHOR,
  createClientMessageIds,
} from "./client-message-ids.js";

/** A record on a clock the test moves by hand. */
function recordWithClock(): { ids: ReturnType<typeof createClientMessageIds>; advance: (ms: number) => void } {
  let time = 1_000_000;
  return { ids: createClientMessageIds(() => time), advance: (ms) => (time += ms) };
}

describe("createClientMessageIds", () => {
  it("answers a remembered pair with its message id, and nothing for another author or id", () => {
    const { ids } = recordWithClock();
    ids.remember("user.a", "client-id-0000001", "msg_1");
    expect(ids.lookup("user.a", "client-id-0000001")).toBe("msg_1");
    expect(ids.lookup("user.b", "client-id-0000001")).toBeUndefined();
    expect(ids.lookup("user.a", "client-id-0000002")).toBeUndefined();
  });

  it("keeps an entry for ten minutes, then forgets it", () => {
    const { ids, advance } = recordWithClock();
    ids.remember("user.a", "client-id-0000001", "msg_1");
    advance(CLIENT_MESSAGE_ID_TTL_MS - 1);
    expect(ids.lookup("user.a", "client-id-0000001")).toBe("msg_1");
    advance(1);
    expect(ids.lookup("user.a", "client-id-0000001")).toBeUndefined();
  });

  it("forgets an entry at its own time when the clock was set back before it was added", () => {
    const { ids, advance } = recordWithClock();
    ids.remember("user.a", "client-id-0000001", "msg_1");
    advance(-100_000);
    ids.remember("user.a", "client-id-0000002", "msg_2");
    // The second entry is due 100 seconds before the first, which is still in front of it.
    advance(CLIENT_MESSAGE_ID_TTL_MS);
    expect(ids.lookup("user.a", "client-id-0000002")).toBeUndefined();
    expect(ids.lookup("user.a", "client-id-0000001")).toBe("msg_1");
  });

  it("keeps at most 64 per author, dropping that author's oldest and nobody else's", () => {
    const { ids } = recordWithClock();
    ids.remember("user.b", "client-id-of-b-01", "msg_b");
    for (let index = 0; index <= MAX_CLIENT_MESSAGE_IDS_PER_AUTHOR; index += 1) {
      ids.remember("user.a", `client-id-a-${String(index).padStart(5, "0")}`, `msg_${index}`);
    }
    expect(ids.lookup("user.a", "client-id-a-00000")).toBeUndefined();
    expect(ids.lookup("user.a", "client-id-a-00001")).toBe("msg_1");
    expect(ids.lookup("user.a", `client-id-a-${String(MAX_CLIENT_MESSAGE_IDS_PER_AUTHOR).padStart(5, "0")}`)).toBe(
      `msg_${MAX_CLIENT_MESSAGE_IDS_PER_AUTHOR}`,
    );
    expect(ids.lookup("user.b", "client-id-of-b-01")).toBe("msg_b");
  });

  it("keeps at most 5,000 in all, dropping the oldest", () => {
    const { ids } = recordWithClock();
    for (let index = 0; index <= MAX_CLIENT_MESSAGE_IDS; index += 1) {
      ids.remember(`user.${index}`, "client-id-0000001", `msg_${index}`);
    }
    expect(ids.lookup("user.0", "client-id-0000001")).toBeUndefined();
    expect(ids.lookup("user.1", "client-id-0000001")).toBe("msg_1");
    expect(ids.lookup(`user.${MAX_CLIENT_MESSAGE_IDS}`, "client-id-0000001")).toBe(`msg_${MAX_CLIENT_MESSAGE_IDS}`);
  });

  it("keeps author ids and client ids apart, so no two pairs share a key", () => {
    const { ids } = recordWithClock();
    ids.remember("user.a:x", "client-id-0000001", "msg_1");
    expect(ids.lookup("user.a", "x:client-id-0000001")).toBeUndefined();
  });

  it("forgets everything on clear", () => {
    const { ids } = recordWithClock();
    ids.remember("user.a", "client-id-0000001", "msg_1");
    ids.clear();
    expect(ids.lookup("user.a", "client-id-0000001")).toBeUndefined();
  });
});
