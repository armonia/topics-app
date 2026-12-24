/**
 * The clearing with the REAL tools on an invented home. Each case is one where a
 * clearing took files in use, or somebody's own files.
 *
 * Never on macOS: there these commands would run on a person's machine, and an
 * invented home is one forgotten variable away from the real one.
 *
 * @covers SYSTEM-DISK-08
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spaceEntries } from "../lib/disk-space-entries";
import { readMachineUse, type MachineUse } from "../lib/disk-space-use";
import { createDiskSpaceService } from "./disk-space-service";

const here = process.platform === "linux";
const withTool = (tool: string) => test.skipIf(!here || !Bun.which(tool));
const OURS = /^(npm_|PNPM|BUN_|UV_|PIP_|GO|CARGO|XDG_|DENO|PLAYWRIGHT|LC_|LANG|HOME$|TMPDIR$|PATH$|TOPICS_SPAWN)/i;
const HOUR = 60 * 60 * 1000;

let root: string;
let home: string;
let saved: [string, string | undefined][];
let children: Bun.Subprocess[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "real-tools-"));
  home = join(root, "home");
  saved = Object.entries(process.env).filter(([k]) => OURS.test(k));
  for (const [k] of saved) if (k !== "PATH") delete process.env[k];
  process.env.HOME = home;
  process.env.TMPDIR = join(root, "tmp");
  mkdirSync(home);
  mkdirSync(process.env.TMPDIR);
  children = [];
});
afterEach(async () => {
  for (const child of children) { child.kill("SIGKILL"); await child.exited; }
  for (const k of Object.keys(process.env)) if (OURS.test(k)) delete process.env[k];
  for (const [k, v] of saved) process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

function put(...parts: string[]): string {
  const path = join(...parts);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "precious");
  return path;
}

/** The real reading of what is held. The other installs of a shared test machine are left out: they would hide the case. */
async function heldNow(): Promise<MachineUse | null> {
  const use = await readMachineUse();
  return use && { ...use, commands: [], startedLately: [] } as MachineUse;
}

/** A program that keeps `cwd` in use, once it is really there. */
async function live(argv: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "ignore", env: { ...process.env } });
  children.push(child);
  await child.stdout.getReader().read();
}

async function clear(id: string, readUse: () => Promise<MachineUse | null> = heldNow) {
  const space = createDiskSpaceService({
    dataDir: join(root, "data"), lowBelowGb: () => 30, readUse,
    entries: spaceEntries({ mediaDir: join(root, "media"), tempFolders: () => [] }),
  });
  space.clearNow(id);
  while (space.state().measuring) await Bun.sleep(10);
  return space.state().log[0]?.result;
}

const npmContent = (cache: string) => put(cache, "_cacache", "content-v2", "sha512", "ab", "cd", "x");
const HOLD = ["sh", "-c", "echo ready; exec sleep 60"];

describe("what is in use stays", () => {
  withTool("bun")("bun: the programs bunx runs from the temp folder", async () => {
    put(home, ".bun", "install", "cache", "is-odd@3.0.1@@@1", "index.js");
    const program = put(process.env.TMPDIR!, `bunx-${process.getuid!()}-cowsay@latest`, "node_modules", "cowsay", "cli.js");
    await clear("bun");
    expect(existsSync(program)).toBe(true);
  }, 90_000);

  withTool("npm")("npx: a program that renamed its process", async () => {
    const piece = join(home, ".npm", "_npx", "0123456789abcdef");
    const program = put(piece, "node_modules", "http-server", "bin.js");
    writeFileSync(program, 'process.title = "http-server"; console.log("ready"); setInterval(() => {}, 1000);');
    put(piece, "package.json");
    writeFileSync(join(piece, "package.json"), '{"dependencies":{"http-server":"^14"}}');
    const old = new Date(Date.now() - 2 * HOUR);
    for (const dir of [piece, join(piece, "node_modules")]) utimesSync(dir, old, old);
    await live(["node", program], root);
    await clear("npx");
    expect(existsSync(program)).toBe(true);
  }, 90_000);

  withTool("npm")("npm: a cache whose folder is a link to another disk", async () => {
    const content = npmContent(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(home, ".npm"));
    await live(HOLD, dirname(content));
    expect(await clear("npm")).toBe("in-use");
    expect(existsSync(content)).toBe(true);
  }, 90_000);

  withTool("npm")("npm: a cache in a folder with an accent, on a server with no locale", async () => {
    process.env.LC_ALL = "C";
    process.env.npm_config_cache = join(root, "caffè");
    const content = npmContent(join(root, "caffè"));
    await live(HOLD, dirname(content));
    expect(await clear("npm")).toBe("in-use");
    expect(existsSync(content)).toBe(true);
  }, 90_000);
});

describe("nobody's own files go", () => {
  withTool("bun")("bun: the cache it empties is not the one that was checked", async () => {
    put(home, ".bun", "install", "cache", "is-odd@3.0.1@@@1", "index.js");
    process.env.XDG_CACHE_HOME = join(root, "xdg");
    const held = put(root, "xdg", ".bun", "install", "cache", "is-even@1.0.0@@@1", "index.js");
    await live(HOLD, dirname(held));
    await clear("bun");
    expect(existsSync(held)).toBe(true);
  }, 90_000);

  const sources = () => [put(root, "project", "src", "index.ts"), put(root, "project", "package.json"), put(root, "project", ".git", "HEAD")];
  for (const [tool, id, variable] of [
    ["bun", "bun", "BUN_INSTALL_CACHE_DIR"], ["uv", "uv", "UV_CACHE_DIR"], ["npm", "npm", "npm_config_cache"],
    ["pip3", "pip", "PIP_CACHE_DIR"], ["go", "go-build", "GOCACHE"], ["pnpm", "pnpm", "npm_config_store_dir"],
  ] as const) {
    withTool(tool)(`${tool}: ${variable} pointed at a project`, async () => {
      const files = sources();
      process.env[variable] = join(root, "project");
      await clear(id);
      expect(files.map((f) => existsSync(f))).toEqual([true, true, true]);
    }, 90_000);
  }

  withTool("pip3")("pip: a folder where a person keeps wheels", async () => {
    process.env.PIP_CACHE_DIR = join(root, "mine");
    const wheel = put(root, "mine", "wheels", "ours-1.0-py3-none-any.whl");
    await clear("pip");
    expect(existsSync(wheel)).toBe(true);
  }, 90_000);

  withTool("go")("go: a folder with a two-letter project and a log", async () => {
    process.env.GOCACHE = join(root, "mine"); // allow-non-english: the variable Go reads
    const files = [put(root, "mine", "ab", "main.go"), put(root, "mine", "log.txt")];
    await clear("go-build");
    expect(files.map((f) => existsSync(f))).toEqual([true, true]);
  }, 90_000);

  withTool("npm")("npm: its cache folder is a link to somewhere else", async () => {
    const content = put(root, "elsewhere", "content-v2", "sha512", "ab", "x");
    mkdirSync(join(home, ".npm"));
    symlinkSync(join(root, "elsewhere"), join(home, ".npm", "_cacache"));
    await clear("npm");
    expect(existsSync(join(home, ".npm", "_cacache"))).toBe(true);
    expect(existsSync(content)).toBe(true);
  }, 90_000);

  withTool("npm")("npm: the old logs next to the cache", async () => {
    npmContent(join(home, ".npm"));
    const logs = Array.from({ length: 15 }, (_, i) => put(home, ".npm", "_logs", `2026-01-01T00_00_${String(i).padStart(2, "0")}_000Z-debug-0.log`));
    await clear("npm");
    expect(logs.filter((f) => existsSync(f))).toHaveLength(15);
  }, 90_000);
});

describe("what may go goes, and only that", () => {
  withTool("npm")("npm", async () => {
    const content = npmContent(join(home, ".npm"));
    const kept = [put(home, ".npm", "_npx", "0123456789abcdef", "package.json"), put(home, ".npm", "mine.txt")];
    expect(await clear("npm")).toBe("cleared");
    expect(existsSync(content)).toBe(false);
    expect(kept.map((f) => readFileSync(f, "utf8"))).toEqual(["precious", "precious"]);
  }, 90_000);

  withTool("pip3")("pip", async () => {
    process.env.PIP_CACHE_DIR = join(root, "pip");
    const gone = [put(root, "pip", "http-v2", "a", "b", "c", "d", "e", "abcde"), put(root, "pip", "wheels", "ab", "cd", "ef", "x-1.0-py3-none-any.whl")];
    const kept = put(root, "pip", "selfcheck", "state");
    expect(await clear("pip")).toBe("cleared");
    expect(gone.map((f) => existsSync(f))).toEqual([false, false]);
    expect(existsSync(kept)).toBe(true);
  }, 90_000);

  withTool("go")("go", async () => {
    process.env.GOCACHE = join(root, "go"); // allow-non-english: the variable Go reads
    const gone = put(root, "go", "ab", `${"ab".repeat(32)}-d`);
    const kept = put(root, "go", "fuzz", "input");
    expect(await clear("go-build")).toBe("cleared");
    expect([existsSync(gone), existsSync(kept)]).toEqual([false, true]);
  }, 90_000);
});

test.skipIf(!here)("a tool too slow to answer is still installed, and is asked again after an hour", async () => {
  const slow = put(root, "bin", "npm");
  writeFileSync(slow, `#!/bin/sh\necho asked >> ${root}/asked\nsleep 5\n`, { mode: 0o755 });
  Bun.spawnSync(["chmod", "755", slow]);
  process.env.PATH = `${join(root, "bin")}:${process.env.PATH}`;
  process.env.TOPICS_SPAWN_TIMEOUT_CAP_MS = "300";
  npmContent(join(home, ".npm"));
  let clock = Date.now();
  const entries = spaceEntries({ mediaDir: join(root, "media"), tempFolders: () => [] }).filter((e) => e.id === "npm");
  const space = createDiskSpaceService({ dataDir: join(root, "data"), entries, lowBelowGb: () => 30, now: () => clock, readUse: heldNow });
  await space.measureAll();
  expect(space.state().entries).toMatchObject([{ id: "npm", bytes: null }]);
  const asked = () => readFileSync(join(root, "asked"), "utf8").trim().split("\n").length;
  expect(asked()).toBe(1);
  await space.measureNext();
  expect(asked()).toBe(1);
  clock += HOUR;
  await space.measureNext();
  expect(asked()).toBe(2);
}, 60_000);
