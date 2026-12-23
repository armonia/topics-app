/**
 * @covers SYSTEM-DISK-07
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spaceEntries, usableCacheDir, type RunTool, type SpaceEntry } from "../lib/disk-space-entries";
import { createDiskSpaceRouter } from "../routes/disk-space";
import { createDiskSpaceService, diskUsage } from "./disk-space-service";

const ENV_NAMES = ["HOME", "BUN_INSTALL", "BUN_INSTALL_CACHE_DIR", "CARGO_HOME", "PLAYWRIGHT_BROWSERS_PATH"] as const;
let root: string;
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "disk-space-"));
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
const noTool: RunTool = async () => ({ ok: false, stdout: "" });
const entry = (over: Partial<SpaceEntry>): SpaceEntry => ({
  id: "a", label: "a", kind: "tool-cache", effect: "redownload", regenerates: true, command: ["a", "clean"], locate: async () => ["/a"], ...over,
});
const service = (entries: SpaceEntry[], over: Partial<Parameters<typeof createDiskSpaceService>[0]> = {}) => createDiskSpaceService({
  dataDir: join(root, "data"), entries, lowBelowGb: () => 30, measureDir: async () => 1000, volume: () => ({ freeGb: 50, pct: 90 }), ...over,
});

describe("where a cache is", () => {
  test("the folder the tool names is the one measured, wherever it was moved", async () => {
    const moved = folder(root, "elsewhere", "_cacache");
    const run: RunTool = async (argv) => (argv[0] === "npm" ? { ok: true, stdout: `npm notice\n${join(root, "elsewhere")}` } : { ok: false, stdout: "" });
    const npm = spaceEntries(folders(), run).find((e) => e.id === "npm")!;
    expect(await npm.locate()).toEqual([moved]);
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
    for (const e of spaceEntries(folders(), noTool)) expect({ id: e.id, paths: await e.locate() }).toEqual({ id: e.id, paths: [] });
  });
});

describe("what may be cleared", () => {
  test("an entry that does not regenerate has no command, and one without a command says why", () => {
    for (const e of spaceEntries(folders(), noTool)) {
      if (!e.regenerates) expect(e.command).toBeNull();
      if (e.command === null) expect(e.shownOnly).toBeDefined();
    }
  });

  test("bun's cache is only shown when projects link into it", async () => {
    const cache = folder(home, ".bun", "install", "cache");
    const space = service(spaceEntries(folders(), noTool));
    const bun = () => space.state().entries.find((e) => e.id === "bun")!;
    await space.measureAll();
    expect(bun().command).toBe("bun pm cache rm");
    mkdirSync(join(cache, "links"));
    await space.measureAll();
    expect(bun()).toMatchObject({ command: null, shownOnly: "projects-link-here" });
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

  test("a missing tool disappears, one not read yet is listed without a size", async () => {
    const space = service([entry({}), entry({ id: "gone", locate: async () => [] })]);
    expect(space.state().entries.map((e) => [e.id, e.bytes])).toEqual([["a", null], ["gone", null]]);
    await space.measureAll();
    expect(space.state().entries.map((e) => [e.id, e.bytes])).toEqual([["a", 1000]]);
  });

  test("the entry read longest ago goes first, one per tick, also after a restart", async () => {
    const seen: string[] = [];
    let clock = 1_000_000_000_000;
    const entries = ["a", "b"].map((id) => entry({ id, locate: async () => { seen.push(id); return [`/${id}`]; } }));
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
