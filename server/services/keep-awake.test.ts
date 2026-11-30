/**
 * @covers KEEPAWAKE-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createKeepAwake, helperCommand } from "./keep-awake";

function fakeHelper() {
  const starts: string[] = [];
  const kills: number[] = [];
  const handlers: Record<string, () => void> = {};
  return {
    starts, kills, handlers,
    start: (c: { cmd: string }) => {
      starts.push(c.cmd);
      const h = {
        kill: () => { kills.push(1); return true; },
        on: (ev: string, fn: () => void) => { handlers[ev] = fn; return h; },
        once: (ev: string, fn: () => void) => { handlers[ev] = fn; return h; },
      };
      return h as never;
    },
  };
}

describe("keep-awake cycle", () => {
  test("0 -> 1 -> 0 turns: acquires once, releases when they end", async () => {
    const f = fakeHelper();
    let working = false;
    const k = createKeepAwake({ enabled: () => true, working: async () => working, platform: "darwin", serverPid: 42, start: f.start });
    await k.tick();
    expect(k.held()).toBe(false);
    working = true;
    await k.tick();
    await k.tick();
    expect(f.starts).toEqual(["caffeinate"]);
    expect(k.held()).toBe(true);
    working = false;
    await k.tick();
    expect(f.kills.length).toBe(1);
    expect(k.held()).toBe(false);
  });

  test("release() (called at shutdown) kills the helper while turns are still in flight, and is idempotent", async () => {
    const f = fakeHelper();
    const k = createKeepAwake({ enabled: () => true, working: async () => true, platform: "darwin", serverPid: 42, start: f.start });
    await k.tick();
    expect(k.held()).toBe(true);
    k.release();
    expect(f.kills.length).toBe(1);
    expect(k.held()).toBe(false);
    k.release();
    expect(f.kills.length).toBe(1);
  });

  test("the graceful shutdown calls keepAwake.release() and stops its timer", () => {
    const src = readFileSync(join(import.meta.dir, "../boot/timers-shutdown.ts"), "utf8");
    expect(src).toMatch(/clearInterval\(keepAwakeTimer\);\s*keepAwake\.release\(\);/);
  });

  test("the switch off releases at once and never acquires again", async () => {
    const f = fakeHelper();
    let on = true;
    const k = createKeepAwake({ enabled: () => on, working: async () => true, platform: "linux", serverPid: 1, start: f.start });
    await k.tick();
    expect(k.held()).toBe(true);
    on = false;
    await k.tick();
    expect(k.held()).toBe(false);
    await k.tick();
    expect(f.starts.length).toBe(1);
  });

  test("a helper that exits by itself is started again at the next tick", async () => {
    const f = fakeHelper();
    const k = createKeepAwake({ enabled: () => true, working: async () => true, platform: "darwin", serverPid: 1, start: f.start });
    await k.tick();
    f.handlers.exit!();
    expect(k.held()).toBe(false);
    await k.tick();
    expect(f.starts.length).toBe(2);
  });

  test("an unknown platform holds nothing", async () => {
    const f = fakeHelper();
    const k = createKeepAwake({ enabled: () => true, working: async () => true, platform: "freebsd", start: f.start });
    await k.tick();
    expect(f.starts.length).toBe(0);
  });
});

describe("helper commands", () => {
  test("macOS ties the assertion to the server pid with -i and -w", () => {
    expect(helperCommand("darwin", 77)).toEqual({ cmd: "caffeinate", args: ["-i", "-w", "77"] });
  });
  test("Linux inhibits idle only and follows the server pid", () => {
    const c = helperCommand("linux", 77)!;
    expect(c.args).toContain("--what=idle");
    expect(c.args).toContain("--pid=77");
  });
  test("Windows sets continuous + system required and waits for the pid", () => {
    const c = helperCommand("win32", 77)!;
    expect(c.args.join(" ")).toContain("0x80000001");
    expect(c.args.join(" ")).toContain("Wait-Process -Id 77");
  });
});
