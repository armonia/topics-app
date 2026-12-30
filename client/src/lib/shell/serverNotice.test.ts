/**
 * @covers RUSTSRV-13
 */
import { describe, it, expect } from "bun:test";
import { orderNotices } from "../../state/notices";
import { parseServerNotice, SERVER_NOTICE_TONES, watchServerNotice, type ServerNotice } from "./serverNotice";

describe("what the shell says about its server", () => {
  it("is read, and anything else is silence", () => {
    expect(parseServerNotice({ state: "bun" })).toBe("bun");
    expect(parseServerNotice({ state: "busy" })).toBe("busy");
    expect(parseServerNotice({ state: "preparing" })).toBe("preparing");
    expect(parseServerNotice({ state: "down" })).toBe("down");
    for (const raw of [null, undefined, "bun", {}, { state: null }, { state: "rust" }]) expect(parseServerNotice(raw)).toBeNull();
  });

  it("explains a long start in front of the lost connection that comes with it", () => {
    const [first] = orderNotices([{ id: "link", tone: "wait" }, { id: "server", tone: SERVER_NOTICE_TONES.preparing }]);
    expect(first?.id).toBe("server");
  });

  it("is asked again, so a failure hours later is seen", async () => {
    const answers: unknown[] = [{ state: null }, { state: "bun" }];
    const seen: (ServerNotice | null)[] = [];
    let stop = () => {};
    await new Promise<void>((done) => {
      stop = watchServerNotice((notice) => {
        seen.push(notice);
        if (notice) done();
      }, 5, async () => answers.shift() ?? { state: "bun" });
    });
    stop();
    expect(seen).toEqual([null, "bun"]);
  });

  it("stays silent with a shell that has no such command", async () => {
    let stop = () => {};
    const notice = await new Promise((done) => {
      stop = watchServerNotice(done, 1000, () => Promise.reject(new Error("unknown command")));
    });
    stop();
    expect(notice).toBeNull();
  });
});
