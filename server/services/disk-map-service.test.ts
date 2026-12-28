/**
 * The disk map: every byte of a disk is in a use or in "not measured", nested
 * folders count once, what grew is named, and reading never waits on a folder.
 *
 * @covers SYSTEM-DISK-11
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogClosed, catalogRoots, catalogSkipped } from "../lib/disk-map-catalog";
import { diskRoundCommand, diskRoundRunner, runInChild, weighOnce, DISK_ROUND_FLAG, type DiskWatch, type RoundPlan, type RunRound, type ScannedNode } from "../lib/disk-scanner";
import { createDiskMapPeers } from "./disk-map-peers";
import { createDiskMapService } from "./disk-map-service";

const base = realpathSync(mkdtempSync(join(tmpdir(), "disk-map-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const fresh = () => mkdtempSync(join(base, "case-"));
const GB = 1e9;
const HOUR = 3_600_000;

const node = (name: string, bytes: number, children: ScannedNode[] = [], extra: Partial<ScannedNode> = {}): ScannedNode =>
  ({ name, dir: true, bytes, reclaim: bytes, files: 1, unreadable: 0, children, ...extra });

/** A round that answers from a function, a root at a time, and keeps the plan it was given. */
function runOf(weigh: (root: string) => ScannedNode | null | Promise<ScannedNode | null>, plans: RoundPlan[] = []): RunRound {
  return async (plan, on) => {
    plans.push(plan);
    for (const [index, root] of plan.roots.entries()) {
      if (index && !(await on.between())) return false;
      on.root(index, await weigh(root.path));
    }
    return true;
  };
}

/** A round that answers from a table, and records what it was told to skip. */
function scripted(sizes: Record<string, () => ScannedNode | null>, skipped: Record<string, string[]> = {}): RunRound {
  const plans: RoundPlan[] = [];
  return runOf((root) => {
    skipped[root] = plans.at(-1)!.roots.find((r) => r.path === root)!.exclude;
    return sizes[root]?.() ?? null;
  }, plans);
}

/** A watch that covers all it is given, and says what was asked of it. */
function watching(calls: string[]): DiskWatch {
  return {
    follow: (roots) => { calls.push(`watch ${roots.join(",")}`); return roots.length; },
    covers: () => true,
    take: () => { calls.push("take"); },
    done: () => { calls.push("done"); },
  };
}

/** No breath between two pieces of a round. */
const service = (deps: Parameters<typeof createDiskMapService>[0]) => createDiskMapService({ sleep: async () => {}, ...deps });

const disk = (used: number) => () => [{ mount: "/", totalBytes: 100 * GB, freeBytes: 100 * GB - used, usedBytes: used }];

describe("disk map", () => {
  test("uses plus not measured is the used space, and a nested folder is left to itself", async () => {
    const skipped: Record<string, string[]> = {};
    const map = service({
      dataDir: fresh(),
      roots: () => [{ use: "apps", path: "/lib" }, { use: "cache", path: "/lib/caches" }],
      scanner: scripted({ "/lib": () => node("lib", 10 * GB), "/lib/caches": () => node("caches", 4 * GB) }, skipped),
      volumes: disk(50 * GB),
    });
    await map.measure();
    const [volume] = (await map.state()).volumes;
    expect(skipped["/lib"]).toEqual(["/lib/caches"]);
    expect(volume!.uses.map((u) => [u.use, u.bytes])).toEqual([["apps", 10 * GB], ["cache", 4 * GB]]);
    expect(volume!.uses.reduce((s, u) => s + (u.bytes ?? 0), 0) + volume!.unmeasuredBytes).toBe(volume!.usedBytes);
    expect(volume!.overcountBytes).toBe(0);
  });

  test("a folder that could not be read has no size, not zero", async () => {
    const map = service({
      dataDir: fresh(),
      roots: () => [{ use: "messages", path: "/private-mail" }, { use: "files", path: "/gone" }],
      scanner: scripted({ "/private-mail": () => node("private-mail", 0, [], { files: 0, unreadable: 1 }) }),
      volumes: disk(GB),
    });
    await map.measure();
    const folders = (await map.state()).volumes[0]!.uses.flatMap((u) => u.folders);
    expect(folders.map((f) => f.bytes)).toEqual([null, null]);
  });

  test("names what grew in a day, the deepest folder first, and what grew unmeasured", async () => {
    let time = Date.parse("2026-01-01T00:00:00Z");
    let child = GB;
    let used = 20 * GB;
    const dataDir = fresh();
    const deps = {
      dataDir,
      now: () => time,
      roots: () => [{ use: "projects", path: "/work" }],
      writerOf: (path: string) => (path === "/work/app" ? { project: "app" } : null),
      scanner: scripted({ "/work": () => node("work", child + GB, [node("app", child)]) }),
      volumes: () => disk(used)(),
    };
    await service(deps).measure();
    time += 25 * HOUR;
    child += 5 * GB;
    used += 8 * GB;
    // A restart reads what was saved.
    const map = service(deps);
    await map.measure();
    const state = await map.state();
    expect(state.growth).toEqual([{ path: "/work/app", use: "projects", bytes: 5 * GB, sinceHours: 25, writer: { project: "app" } }]);
    expect(state.volumes[0]!.grownBytes).toBe(8 * GB);
    expect(state.volumes[0]!.unmeasuredGrownBytes).toBe(3 * GB);
  });

  test("answers from the saved measure while a folder is still being weighed", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((r) => { release = r; });
    const map = service({
      dataDir: fresh(),
      roots: () => [{ use: "apps", path: "/slow" }],
      scanner: runOf(async () => { await blocked; return node("slow", GB); }),
      volumes: disk(2 * GB),
    });
    const round = map.measure();
    const started = performance.now();
    expect((await map.state()).measuring).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
    release();
    await round;
  });

  test("a watched round reuses what the last one read, and reads everything again only once a week", async () => {
    let time = Date.parse("2026-01-01T00:00:00Z");
    const calls: string[] = [];
    const plans: RoundPlan[] = [];
    let made = 0;
    const map = service({
      dataDir: fresh(),
      now: () => time,
      watch: true,
      newWatch: () => { made++; return watching(calls); },
      roots: () => [{ use: "files", path: "/a" }, { use: "messages", path: "/shut" }],
      closed: () => ["/shut"],
      scanner: runOf(() => node("a", GB), plans),
      volumes: disk(2 * GB),
    });
    const measure = async (after: number) => { calls.length = 0; time += after; await map.measure(); return [calls.join(" "), plans.at(-1)!.roots.map((r) => r.reuse)]; };
    expect(await measure(0)).toEqual(["watch /a take done", [false]]);
    expect(await measure(HOUR)).toEqual(["watch /a take done", [true]]);
    expect(await measure(7 * 24 * HOUR)).toEqual(["watch /a take done", [false]]);
    expect(made).toBe(1);
  });

  test("a stopped round keeps its marks for the next one", async () => {
    const calls: string[] = [];
    const map = service({
      dataDir: fresh(),
      watch: true,
      newWatch: () => watching(calls),
      roots: () => [{ use: "files", path: "/a" }],
      scanner: async () => false,
      volumes: disk(2 * GB),
    });
    await map.measure();
    expect(calls).toEqual(["watch /a", "take"]);
  });

  test("without a watch every round reads everything", async () => {
    const plans: RoundPlan[] = [];
    const map = service({
      dataDir: fresh(),
      watch: false,
      roots: () => [{ use: "files", path: "/a" }],
      scanner: runOf(() => node("a", GB), plans),
      volumes: disk(2 * GB),
    });
    await map.measure();
    await map.measure();
    expect(plans.map((p) => [p.roots[0]!.reuse, p.marks])).toEqual([[false, undefined], [false, undefined]]);
  });

  test("the compiled binary is asked by flag, a checkout by its script", () => {
    expect(diskRoundCommand({ execPath: "/bin/topics-server", exists: () => false })).toEqual(["/bin/topics-server", DISK_ROUND_FLAG]);
    expect(diskRoundCommand({ execPath: "/bin/bun" })[1]).toEndWith("disk-round-main.ts");
  });

  test("a process that dies before the end fails the round", async () => {
    const run = runInChild([process.execPath, "-e", "process.exit(3)"]);
    await expect(run({ roots: [], closed: [], depth: 0, top: 0 }, { root: () => {}, between: async () => true })).rejects.toThrow();
  });

  test("a process that stops answering is ended, and a wait between two slices does not count", async () => {
    const plan = { roots: [], closed: [], depth: 0, top: 0 };
    const on = { root: () => {}, between: async () => true };
    const mute = runInChild([process.execPath, "-e", "setInterval(() => {}, 1000)"], 300);
    await expect(mute(plan, on)).rejects.toThrow("said nothing");

    // A tick, then done as soon as the server says to go on.
    const script = `let n = 0; process.stdin.on("data", () => { console.log(JSON.stringify(n++ ? { done: true } : { tick: true })); if (n > 1) process.exit(0); });`;
    const hot = runInChild([process.execPath, "-e", script], 1_000);
    expect(await hot(plan, { root: () => {}, between: async () => { await Bun.sleep(1_500); return true; } })).toBe(true);
  });

  test.skipIf(!diskRoundRunner())("the built scanner weighs a real folder in its own process, then only what changed", async () => {
    const dir = fresh();
    mkdirSync(join(dir, "used", "deep"), { recursive: true });
    mkdirSync(join(dir, "used", "still"), { recursive: true });
    writeFileSync(join(dir, "used", "deep", "file"), Buffer.alloc(2_000_000, 7));
    const dataDir = fresh();
    const map = service({ dataDir, watch: true, roots: () => [{ use: "files", path: join(dir, "used") }] });
    const folder = async () => (await map.state()).volumes.flatMap((v) => v.uses).flatMap((u) => u.folders)[0]!;
    await map.measure();
    expect((await folder()).bytes).toBeGreaterThanOrEqual(2_000_000);
    expect((await folder()).children[0]!.name).toBe("deep");
    writeFileSync(join(dir, "used", "deep", "file"), Buffer.alloc(5_000_000, 7));
    await Bun.sleep(300);
    await map.measure();
    expect((await folder()).bytes).toBeGreaterThanOrEqual(5_000_000);
    expect(await weighOnce(diskRoundRunner()!, join(dir, "used"), [])).toBeGreaterThanOrEqual(5_000_000);
  });
});

describe("disk map catalog", () => {
  test("a person's configuration adds and removes places; missing and swallowing folders are left out", () => {
    const home = fresh();
    for (const dir of ["Documents", "Downloads", "extra"]) mkdirSync(join(home, dir));
    const dataDir = fresh();
    writeFileSync(join(dataDir, "disk-map.config.json"), JSON.stringify({
      add: [{ use: "games", path: "~/extra" }, { use: "apps", path: "%NOT_SET%/x" }, { use: "apps", path: "/" }],
      remove: ["~/Downloads"],
    }));
    const roots = catalogRoots(dataDir, [], { platform: "linux", home, env: {} });
    const mine = roots.filter((r) => r.path.startsWith(home));
    expect(mine).toEqual([{ use: "games", path: join(home, "extra") }, { use: "files", path: join(home, "Documents") }]);
    expect(roots.some((r) => r.path === "/")).toBe(false);
  });
});

describe("other apps' data", () => {
  test("is not walked on macOS until the person says so", async () => {
    const dataDir = fresh();
    const at = { platform: "darwin" as const, home: "/Users/someone" };
    expect(catalogClosed(dataDir, at)).toContain("/Users/someone/Library/Messages");
    const asked: string[] = [];
    const map = service({
      dataDir,
      roots: () => [{ use: "messages", path: "/Users/someone/Library/Messages" }],
      closed: () => catalogClosed(dataDir, at),
      scanner: runOf((root) => { asked.push(root); return node("x", GB); }),
      volumes: disk(2 * GB),
    });
    await map.measure();
    expect(asked).toEqual([]);
    expect((await map.state()).volumes[0]!.uses[0]!.folders[0]!.bytes).toBeNull();
    writeFileSync(join(dataDir, "disk-map.config.json"), JSON.stringify({ protected: true }));
    expect(catalogClosed(dataDir, at)).not.toContain("/Users/someone/Library/Messages");
  });
});

describe("maps of the nodes", () => {
  test("answers at once, keeps the last map of a node that went away, and says an old build", async () => {
    let time = 0;
    let answer: () => Response = () => Response.json({ scanner: true, measuring: false, measuredAt: null, volumes: [], growth: [] });
    const peers = createDiskMapPeers({
      dataDir: fresh(),
      now: () => time,
      nodes: () => [{ id: "n1", name: "Node", baseUrl: "http://node" }],
      tokenOf: () => "token",
      fetch: async () => answer(),
    });
    time = 100_000;
    expect(peers.list()[0]!.state).toBe("waiting");
    await Bun.sleep(5);
    expect(peers.list()[0]!.state).toBe("ok");
    answer = () => { throw new Error("asleep"); };
    time += 100_000;
    peers.list();
    await Bun.sleep(5);
    expect(peers.list()[0]).toMatchObject({ state: "unreachable", map: { scanner: true } });
    answer = () => new Response("no", { status: 403 });
    time += 100_000;
    peers.list();
    await Bun.sleep(5);
    expect(peers.list()[0]!.state).toBe("unsupported");
  });
});

describe("a round on a real Mac", () => {
  test("never enters /System/Volumes, which holds the whole disk a second time", async () => {
    expect(catalogSkipped("darwin")).toEqual(["/System/Volumes"]);
    expect(catalogSkipped("linux")).toEqual([]);
    const skipped: Record<string, string[]> = {};
    const map = service({
      dataDir: fresh(),
      roots: () => [{ use: "system", path: "/System" }, { use: "apps", path: "/Applications" }],
      skipped: () => catalogSkipped("darwin"),
      scanner: scripted({ "/System": () => node("System", 12 * GB), "/Applications": () => node("Applications", GB) }, skipped),
      volumes: disk(50 * GB),
    });
    await map.measure();
    expect(skipped["/System"]).toEqual(["/System/Volumes"]);
    expect(skipped["/Applications"]).toEqual([]);
  });

  test("a use that could not be read at all says so, never 0 B, and one read in part is a floor", async () => {
    const blind = () => node("x", 0, [], { files: 0, unreadable: 1 });
    const map = service({
      dataDir: fresh(),
      roots: () => [
        { use: "messages", path: "/m/Messages" }, { use: "messages", path: "/m/Mail" },
        { use: "files", path: "/f/open" }, { use: "files", path: "/f/shut" },
      ],
      scanner: scripted({ "/m/Messages": blind, "/m/Mail": blind, "/f/open": () => node("open", GB), "/f/shut": blind }),
      volumes: disk(5 * GB),
    });
    await map.measure();
    const uses = (await map.state()).volumes[0]!.uses;
    expect(uses.map((u) => [u.use, u.bytes, u.partial])).toEqual([["files", GB, true], ["messages", null, true]]);
  });

  test("what is beyond the kept folders is said by number and weight", async () => {
    const map = service({
      dataDir: fresh(),
      roots: () => [{ use: "apps", path: "/lib" }],
      scanner: scripted({ "/lib": () => node("lib", 10 * GB, [node("a", 7 * GB)], { restCount: 31, restBytes: 3 * GB }) }),
      volumes: disk(20 * GB),
    });
    await map.measure();
    expect((await map.state()).volumes[0]!.uses[0]!.folders[0]!.rest).toEqual({ count: 31, bytes: 3 * GB });
  });

  /** A round over two folders, the first walked in three slices. */
  function inPieces(over: Partial<Parameters<typeof createDiskMapService>[0]> = {}) {
    const calls: string[] = [];
    const map = service({
      dataDir: fresh(),
      roots: () => [{ use: "apps", path: "/big" }, { use: "files", path: "/next" }],
      scanner: async (plan, on) => {
        for (const [index, root] of plan.roots.entries()) {
          for (let slice = 0; slice < (root.path === "/big" ? 3 : 1); slice++) {
            calls.push(`read ${root.path}`);
            if (!(await on.between())) return false;
          }
          calls.push(`weigh ${root.path}`);
          on.root(index, node("x", GB));
        }
        return true;
      },
      volumes: disk(5 * GB),
      ...over,
    });
    return { map, calls };
  }

  test("starts by itself at most once a day, and never on a hot computer", async () => {
    let time = Date.parse("2026-01-01T00:00:00Z");
    let hot = true;
    const { map } = inPieces({ now: () => time, hot: () => hot });
    expect(map.due()).toBe(false);
    hot = false;
    expect(map.due()).toBe(true);
    await map.measure();
    time += 23 * HOUR;
    expect(map.due()).toBe(false);
    time += HOUR;
    expect(map.due()).toBe(true);
  });

  test("rests longer between two pieces on a hot computer, and still ends", async () => {
    let hot = false;
    const waits: number[] = [];
    const seen: boolean[] = [];
    const { map, calls } = inPieces({
      hot: () => hot,
      sleep: async (ms) => {
        waits.push(ms);
        // Hot from the second breath to the end.
        if (waits.length === 2) hot = true;
        if (ms > 1000) {
          const { paused, progress } = await map.state();
          expect(progress).toEqual({ read: expect.any(Number), total: expect.any(Number) });
          seen.push(paused);
        }
      },
    });
    await map.measure();
    expect(seen).toEqual([true, true, true, true]);
    expect(calls).toEqual(["read /big", "read /big", "read /big", "weigh /big", "read /next", "weigh /next"]);
    expect(await map.state()).toMatchObject({ paused: false, measuring: false });
  });

  test("a round cut by a restart goes on from where it was", async () => {
    const dataDir = fresh();
    const began = Date.parse("2026-01-01T00:00:00Z");
    let time = began;
    const plans: RoundPlan[] = [];
    const start = (hot: boolean) => service({
      dataDir,
      now: () => time,
      hot: () => hot,
      sleep: async () => {},
      roots: () => [{ use: "apps", path: "/a" }, { use: "apps", path: "/b" }],
      scanner: runOf(() => node("x", GB), plans),
      volumes: disk(5 * GB),
    });
    await start(false).measure();
    expect(start(false).due()).toBe(false);

    // As a server that ended after the first folder leaves it.
    const file = join(dataDir, "disk-map.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    delete saved.roots["/b"];
    const cut = JSON.stringify({ ...saved, underWay: true, measuredAt: null });
    writeFileSync(file, cut);
    time += 3 * HOUR;
    const resumed = start(true);
    expect(resumed.due()).toBe(true);
    await resumed.measure();
    await resumed.measure();
    expect(plans.map((p) => p.since)).toEqual([undefined, began, undefined]);

    writeFileSync(file, cut);
    const once = start(true);
    await once.measure();
    const times = (await once.state()).volumes[0]!.uses[0]!.folders.map((f) => [f.path, f.measuredAt]).sort();
    expect(times).toEqual([["/a", new Date(began).toISOString()], ["/b", new Date(time).toISOString()]]);
    expect((await once.state()).measuredAt).toBe(new Date(began).toISOString());

    writeFileSync(file, cut);
    time += 24 * HOUR;
    expect(start(true).due()).toBe(false);
    expect(start(false).due()).toBe(true);
  });

  test("a stopped round ends at the next piece, also while it waits, and is not a whole measure", async () => {
    let stopAt = 2;
    const { map, calls } = inPieces({ sleep: async () => { if (--stopAt === 0) map.stop(); } });
    await map.measure();
    expect(calls).toEqual(["read /big"]);
    expect(await map.state()).toMatchObject({ measuredAt: null, measuring: false });
    expect(map.due()).toBe(false);

    const hot = inPieces({ hot: () => true, sleep: (ms) => (ms > 1000 ? new Promise<void>(() => {}) : Promise.resolve()) });
    const round = hot.map.measure();
    await Bun.sleep(5);
    hot.map.stop();
    await round;
    expect(hot.calls).toEqual([]);
  });

  test("answers in time from the last reading while a disk does not", async () => {
    let calls = 0;
    const map = service({
      dataDir: fresh(),
      roots: () => [],
      scanner: null,
      volumes: () => (++calls === 1 ? disk(GB)() : new Promise<never>(() => {})),
    });
    await map.state();
    const started = performance.now();
    expect((await map.state()).volumes).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
