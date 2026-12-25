/**
 * @covers SYSTEM-DISK-07
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spaceEntries, usableCacheDir, type RunTool, type SpaceEntry } from "../lib/disk-space-entries";
import { createDiskSpaceRouter } from "../routes/disk-space";
import { createDiskSpaceService, diskUsage } from "./disk-space-service";

const ENV_NAMES = ["HOME", "XDG_CACHE_HOME", "BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "CARGO_HOME", "PLAYWRIGHT_BROWSERS_PATH"] as const;
let root: string;
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "disk-space-")));
  home = join(root, "home");
  mkdirSync(home);
  saved = Object.fromEntries(ENV_NAMES.map((k) => [k, process.env[k]]));
  for (const k of ENV_NAMES) delete process.env[k];
  process.env.HOME = home;
});
afterEach(() => {
  for (const k of ENV_NAMES) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(root, { recursive: true, force: true });
});

function folder(...parts: string[]): string {
  const dir = join(...parts);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "file"), "x".repeat(50_000));
  return dir;
}
const folders = () => ({ mediaDir: join(root, "media"), tempFolders: () => [] });
const noTool: RunTool = async () => ({ outcome: "missing", stdout: "" });
const at = (...paths: string[]) => ({ paths, targets: [{ dir: paths[0]!, argv: ["a", "clean"], env: {} }] });
const entry = (over: Partial<SpaceEntry>): SpaceEntry => ({
  id: "a", label: "a", kind: "tool-cache", effect: "redownload", regenerates: true, command: ["a", "clean"], locate: async () => at("/a"), ...over,
});
const service = (entries: SpaceEntry[], over: Partial<Parameters<typeof createDiskSpaceService>[0]> = {}) => createDiskSpaceService({
  dataDir: join(root, "data"), entries, lowBelowGb: () => 30, measureDir: async () => 1000, volume: () => ({ freeGb: 50, pct: 90 }), ...over,
});

describe("where a cache is", () => {
  test("the folder the tool names is the one measured, wherever it was moved", async () => {
    const moved = join(root, "elsewhere", "_cacache");
    folder(moved, "content-v2", "sha512");
    const run: RunTool = async (argv) => (argv[0] === "npm" ? { outcome: "ok", stdout: `npm notice\n${join(root, "elsewhere")}` } : { outcome: "missing", stdout: "" });
    const npm = spaceEntries(folders(), run).find((e) => e.id === "npm")!;
    expect(await npm.locate()).toMatchObject({ paths: [moved], targets: [{ dir: moved }] });
  });

  test("the home folder, or one that contains it, is never taken for a cache", () => {
    expect(usableCacheDir(home)).toBeNull();
    expect(usableCacheDir(root)).toBeNull();
    expect(usableCacheDir("/")).toBeNull();
    expect(usableCacheDir("relative")).toBeNull();
    const inside = folder(home, "..cache");
    expect(usableCacheDir(inside)).toBe(inside);
  });

  test("on a machine with no tool there is nothing to locate", async () => {
    for (const e of spaceEntries(folders(), noTool)) expect({ id: e.id, found: await e.locate() }).toEqual({ id: e.id, found: e.kind === "topics" ? "empty" : "absent" });
  });

  test("a tool that is installed stays with zero when it has no cache, whichever it is", async () => {
    const run: RunTool = async (argv) => ({ outcome: "ok", stdout: argv[0] === "deno" ? JSON.stringify({ denoDir: join(root, "none") }) : join(root, "none") });
    const space = service(spaceEntries(folders(), run));
    await space.measureAll();
    const all = spaceEntries(folders(), run).map((e) => e.id);
    expect(space.state().entries.map((e) => [e.id, e.bytes])).toEqual(all.map((id) => [id, 0]));
  });

  test("a folder that is there and cannot be a cache is not measured, never zero", async () => {
    const run: RunTool = async (argv) => (argv[0] === "uv" ? { outcome: "ok", stdout: home } : { outcome: "missing", stdout: "" });
    const space = service(spaceEntries(folders(), run));
    await space.measureAll();
    expect(space.state().entries.find((e) => e.id === "uv")).toMatchObject({ bytes: null });
  });
});

describe("what may be cleared", () => {
  /** On a disk that is not connected the nearest folder left is the system's, where disks are mounted. */
  test("a cache on a disk that is not connected, or that cannot be read, is not measured, never zero", async () => {
    const mounts = join(root, "mounts");
    mkdirSync(join(mounts, "locked"), { recursive: true });
    symlinkSync(join(root, "unplugged"), join(root, "dangling"));
    const bytesOf = async (path: string) => {
      const run: RunTool = async (argv) => (argv[0] === "npm" ? { outcome: "ok", stdout: path } : { outcome: "missing", stdout: "" });
      const space = service(spaceEntries(folders(), run).filter((e) => e.id === "npm"));
      await space.measureAll();
      return space.state().entries[0]!.bytes;
    };
    // `/proc` and `/System` stand for the mount point where root runs the tests: nobody creates a folder there.
    const system = process.platform === "darwin" ? "/System" : "/proc";
    expect(await bytesOf(`${system}/unplugged-disk/npm`)).toBeNull();
    expect(await bytesOf(join(root, "dangling"))).toBeNull();
    expect(await bytesOf(join(root, "never", "used"))).toBe(0);
    if (process.getuid?.() === 0) return;
    mkdirSync(join(mounts, "locked", "_cacache"));
    chmodSync(join(mounts, "locked"), 0o000);
    chmodSync(mounts, 0o555);
    try {
      expect(await bytesOf(join(mounts, "locked"))).toBeNull();
      expect(await bytesOf(join(mounts, "unplugged", "npm"))).toBeNull();
    } finally { chmodSync(mounts, 0o755); chmodSync(join(mounts, "locked"), 0o755); }
  });

  test("an entry that does not regenerate has no command, and one without a command says why", () => {
    for (const e of spaceEntries(folders(), noTool)) {
      if (!e.regenerates) expect(e.command).toBeNull();
      if (e.command === null) expect(e.shownOnly).toBeDefined();
    }
  });

  test("a cache programs run from has no command, wherever it is", async () => {
    folder(home, ".bun", "install", "cache");
    const space = service(spaceEntries(folders(), noTool));
    await space.measureAll();
    expect(space.state().entries.find((e) => e.id === "bun")).toMatchObject({ bytes: 1000, command: null, shownOnly: "programs-run-from-here" });
  });
});

describe("measuring", () => {
  test("the size is what the folder takes on disk, and the folder is left as it was", async () => {
    const dir = folder(home, "cache");
    const bytes = await diskUsage(dir);
    expect(bytes).toBeGreaterThanOrEqual(50_000);
    expect(bytes).toBeLessThan(200_000);
    expect(existsSync(join(dir, "file"))).toBe(true);
    expect(await diskUsage(join(home, "missing"))).toBeNull();
  });

  test("a reading that fails is not measured, never zero", async () => {
    const space = service([entry({})], { measureDir: async () => null });
    await space.measureAll();
    expect(space.state().entries[0]!.bytes).toBeNull();
  });

  test("a tool that does not answer stays, not measured, and is asked again after an hour", async () => {
    let asked = 0;
    let clock = 1_000_000_000_000;
    const space = service([entry({ locate: async () => { asked++; return "silent"; } })], { now: () => clock });
    await space.measureNext();
    expect(space.state().entries).toMatchObject([{ id: "a", bytes: null }]);
    await space.measureNext();
    expect(asked).toBe(1);
    clock += 60 * 60 * 1000;
    await space.measureNext();
    expect(asked).toBe(2);
  });

  test("a missing tool disappears, one not read yet is listed without a size", async () => {
    const space = service([entry({}), entry({ id: "gone", locate: async () => "absent" })]);
    expect(space.state().entries.map((e) => [e.id, e.bytes])).toEqual([["a", null], ["gone", null]]);
    await space.measureAll();
    expect(space.state().entries.map((e) => [e.id, e.bytes])).toEqual([["a", 1000]]);
  });

  test("the entry read longest ago goes first, one per tick, also after a restart", async () => {
    const seen: string[] = [];
    let clock = 1_000_000_000_000;
    const entries = ["a", "b"].map((id) => entry({ id, locate: async () => { seen.push(id); return at(`/${id}`); } }));
    const over = { now: () => clock };
    await service(entries, over).measureNext();
    clock += 1000;
    const restarted = service(entries, over);
    await restarted.measureNext();
    await restarted.measureNext();
    expect(seen).toEqual(["a", "b"]);
    clock += 7 * 60 * 60 * 1000;
    await restarted.measureNext();
    expect(seen).toEqual(["a", "b", "a"]);
  });

  test("two readings never overlap", async () => {
    let running = 0;
    let most = 0;
    const space = service([entry({}), entry({ id: "b" })], {
      measureDir: async () => { most = Math.max(most, ++running); await Bun.sleep(5); running--; return 1; },
    });
    await Promise.all([space.measureAll(), space.measureNext(), space.measureAll()]);
    expect(most).toBe(1);
  });
});

test("the disk is low under the floor, and an unreadable volume is not called low", () => {
  expect(service([], { volume: () => ({ freeGb: 29, pct: 97 }) }).state()).toMatchObject({ low: true, lowBelowBytes: 30e9, volume: { freeBytes: 29e9 } });
  expect(service([], { volume: () => ({ freeGb: 31, pct: 97 }) }).state().low).toBe(false);
  expect(service([], { volume: () => null }).state()).toMatchObject({ low: false, volume: null });
});

test("the routes: read, measure now, and nothing else", async () => {
  const space = service([entry({})]);
  const route = createDiskSpaceRouter({ db: new Database(":memory:"), json: (body: unknown, status = 200) => Response.json(body, { status }), readJSON: async () => null }, space);
  const call = (method: string, path: string) => route(new Request(`http://x${path}`, { method }), new URL(`http://x${path}`), path, method);
  expect((await call("POST", "/api/disk-space/measure"))!.status).toBe(202);
  while (space.state().measuring) await Bun.sleep(1);
  expect(await (await call("GET", "/api/disk-space"))!.json()).toMatchObject({ measuring: false, entries: [{ id: "a", bytes: 1000 }] });
  expect(await call("DELETE", "/api/disk-space")).toBeNull();
  expect(JSON.parse(readFileSync(join(root, "data", "disk-space.json"), "utf8")).measures.a.bytes).toBe(1000);
});
