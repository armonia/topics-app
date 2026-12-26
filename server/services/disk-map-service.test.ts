/**
 * The disk map: every byte of a disk is in a use or in "not measured", nested
 * folders count once, what grew is named, and reading never waits on a folder.
 *
 * @covers SYSTEM-DISK-10
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogClosed, catalogRoots } from "../lib/disk-map-catalog";
import { diskScanner, type NewScanSession, type ScannedNode } from "../lib/disk-scanner";
import { createDiskMapPeers } from "./disk-map-peers";
import { createDiskMapService } from "./disk-map-service";

const base = realpathSync(mkdtempSync(join(tmpdir(), "disk-map-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const fresh = () => mkdtempSync(join(base, "case-"));
const GB = 1e9;
const HOUR = 3_600_000;

const node = (name: string, bytes: number, children: ScannedNode[] = [], extra: Partial<ScannedNode> = {}): ScannedNode =>
  ({ name, dir: true, bytes, reclaim: bytes, files: 1, unreadable: 0, children, ...extra });

/** A session that watches what it is given and records how each round was begun. */
function session(scan: (root: string, exclude: string[]) => Promise<ScannedNode | null>, calls: string[] = []) {
  return {
    watch: (roots: string[]) => { calls.push(`watch ${roots.join(",")}`); return roots.length; },
    beginRound: () => { calls.push("begin"); },
    forget: () => { calls.push("forget"); },
    round: () => ({ listed: 0, reused: 0 }),
    scan,
  };
}

/** A scanner that answers from a table, and records what it was told to skip. */
function scripted(sizes: Record<string, () => ScannedNode | null>, skipped: Record<string, string[]> = {}): NewScanSession {
  return () => session(async (root, exclude) => { skipped[root] = exclude; return sizes[root]?.() ?? null; });
}

const disk = (used: number) => () => [{ mount: "/", totalBytes: 100 * GB, freeBytes: 100 * GB - used, usedBytes: used }];

describe("disk map", () => {
  test("uses plus not measured is the used space, and a nested folder is left to itself", async () => {
    const skipped: Record<string, string[]> = {};
    const map = createDiskMapService({
      dataDir: fresh(),
      roots: () => [{ use: "apps", path: "/lib" }, { use: "cache", path: "/lib/caches" }],
      scanner: scripted({ "/lib": () => node("lib", 10 * GB), "/lib/caches": () => node("caches", 4 * GB) }, skipped),
      volumes: disk(50 * GB),
    });
    await map.measure();
    const [volume] = map.state().volumes;
    expect(skipped["/lib"]).toEqual(["/lib/caches"]);
    expect(volume!.uses.map((u) => [u.use, u.bytes])).toEqual([["apps", 10 * GB], ["cache", 4 * GB]]);
    expect(volume!.uses.reduce((s, u) => s + u.bytes, 0) + volume!.unmeasuredBytes).toBe(volume!.usedBytes);
    expect(volume!.overcountBytes).toBe(0);
  });

  test("a folder that could not be read has no size, not zero", async () => {
    const map = createDiskMapService({
      dataDir: fresh(),
      roots: () => [{ use: "messages", path: "/private-mail" }, { use: "files", path: "/gone" }],
      scanner: scripted({ "/private-mail": () => node("private-mail", 0, [], { files: 0, unreadable: 1 }) }),
      volumes: disk(GB),
    });
    await map.measure();
    const folders = map.state().volumes[0]!.uses.flatMap((u) => u.folders);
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
    await createDiskMapService(deps).measure();
    time += 25 * HOUR;
    child += 5 * GB;
    used += 8 * GB;
    // A restart reads what was saved.
    const map = createDiskMapService(deps);
    await map.measure();
    const state = map.state();
    expect(state.growth).toEqual([{ path: "/work/app", use: "projects", bytes: 5 * GB, sinceHours: 25, writer: { project: "app" } }]);
    expect(state.volumes[0]!.grownBytes).toBe(8 * GB);
    expect(state.volumes[0]!.unmeasuredGrownBytes).toBe(3 * GB);
  });

  test("answers from the saved measure while a folder is still being weighed", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((r) => { release = r; });
    const map = createDiskMapService({
      dataDir: fresh(),
      roots: () => [{ use: "apps", path: "/slow" }],
      scanner: () => session(async () => { await blocked; return node("slow", GB); }),
      volumes: disk(2 * GB),
    });
    const round = map.measure();
    const started = performance.now();
    expect(map.state().measuring).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
    release();
    await round;
  });

  test("a watching scanner is kept and reads everything again only once a week", async () => {
    let time = Date.parse("2026-01-01T00:00:00Z");
    const calls: string[] = [];
    let made = 0;
    const map = createDiskMapService({
      dataDir: fresh(),
      now: () => time,
      watch: true,
      roots: () => [{ use: "files", path: "/a" }, { use: "messages", path: "/shut" }],
      closed: () => ["/shut"],
      scanner: () => { made++; return session(async () => node("a", GB), calls); },
      volumes: disk(2 * GB),
    });
    const round = async (after: number) => { calls.length = 0; time += after; await map.measure(); return [...calls]; };
    expect(await round(0)).toEqual(["watch /a", "forget", "begin"]);
    expect(await round(HOUR)).toEqual(["watch /a", "begin"]);
    expect(await round(7 * 24 * HOUR)).toEqual(["watch /a", "forget", "begin"]);
    expect(made).toBe(1);
  });

  test("a scanner that does not watch reads everything at every round", async () => {
    const calls: string[] = [];
    const map = createDiskMapService({
      dataDir: fresh(),
      watch: false,
      roots: () => [{ use: "files", path: "/a" }],
      scanner: () => session(async () => node("a", GB), calls),
      volumes: disk(2 * GB),
    });
    await map.measure();
    await map.measure();
    expect(calls).toEqual(["forget", "begin", "forget", "begin"]);
  });

  test.skipIf(!diskScanner())("the built scanner weighs a real folder", async () => {
    const dir = fresh();
    mkdirSync(join(dir, "used", "deep"), { recursive: true });
    writeFileSync(join(dir, "used", "deep", "file"), Buffer.alloc(2_000_000, 7));
    const map = createDiskMapService({ dataDir: fresh(), roots: () => [{ use: "files", path: join(dir, "used") }] });
    await map.measure();
    const folder = map.state().volumes.flatMap((v) => v.uses).flatMap((u) => u.folders)[0]!;
    expect(folder.bytes).toBeGreaterThanOrEqual(2_000_000);
    expect(folder.children[0]!.name).toBe("deep");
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
    const map = createDiskMapService({
      dataDir,
      roots: () => [{ use: "messages", path: "/Users/someone/Library/Messages" }],
      closed: () => catalogClosed(dataDir, at),
      scanner: () => session(async (root) => { asked.push(root); return node("x", GB); }),
      volumes: disk(2 * GB),
    });
    await map.measure();
    expect(asked).toEqual([]);
    expect(map.state().volumes[0]!.uses[0]!.folders[0]!.bytes).toBeNull();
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
