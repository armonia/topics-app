/**
 * @covers RUSTSRV-13
 */
import { describe, it, expect } from "bun:test";
import { orderNotices } from "../../state/notices";
import { parseServerNotice, retryServer, SERVER_NOTICE_TONES, watchServerNotice, type ServerReport } from "./serverNotice";

describe("what the shell says about its server", () => {
  it("is read, and anything else is silence", () => {
    expect(parseServerNotice({ state: "busy", retry: false })).toEqual({ state: "busy", retry: false });
    expect(parseServerNotice({ state: "preparing" })).toEqual({ state: "preparing", retry: false });
    expect(parseServerNotice({ state: "down", retry: true })).toEqual({ state: "down", retry: true });
    for (const raw of [null, undefined, "down", {}, { state: null }, { state: "bun" }]) expect(parseServerNotice(raw)).toBeNull();
  });

  it("explains a long start in front of the lost connection that comes with it", () => {
    const [first] = orderNotices([{ id: "link", tone: "wait" }, { id: "server", tone: SERVER_NOTICE_TONES.preparing }]);
    expect(first?.id).toBe("server");
  });

  it("is asked again, so a failure hours later is seen", async () => {
    const answers: unknown[] = [{ state: null }, { state: "down", retry: true }];
    const seen: (ServerReport | null)[] = [];
    let stop = () => {};
    await new Promise<void>((done) => {
      stop = watchServerNotice((notice) => {
        seen.push(notice);
        if (notice) done();
      }, 5, async () => answers.shift() ?? { state: "down", retry: true });
    });
    stop();
    expect(seen).toEqual([null, { state: "down", retry: true }]);
  });

  it("stays silent with a shell that has no such command", async () => {
    let stop = () => {};
    const notice = await new Promise((done) => {
      stop = watchServerNotice(done, 1000, () => Promise.reject(new Error("unknown command")));
    });
    stop();
    expect(notice).toBeNull();
  });

  it("sends «Retry» to the shell, and survives a shell that refuses", async () => {
    const asked: string[] = [];
    expect(await retryServer(async (cmd) => (asked.push(cmd), true))).toBe(true);
    expect(asked).toEqual(["server_retry"]);
    expect(await retryServer(() => Promise.reject(new Error("unknown command")))).toBe(false);
  });
});
