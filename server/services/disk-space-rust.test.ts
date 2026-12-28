/**
 * The build folders of Rust, with the REAL cargo on projects made for the test.
 * Each case is one where clearing would have broken a build, a program or
 * somebody's own files.
 *
 * On macOS only in CI: everything here is under a temporary folder, and still a
 * clearing never runs on a person's machine to try it.
 *
 * @covers SYSTEM-DISK-09
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { RUST_QUIET_HOURS, spaceEntries } from "../lib/disk-space-entries";
import { buildFolders } from "../lib/disk-space-rust";
import { readMachineUse, type MachineUse } from "../lib/disk-space-use";
import { createDiskSpaceService } from "./disk-space-service";

const HOUR = 60 * 60 * 1000;
const cargo = Bun.which("cargo");
const here = process.platform === "linux" || (process.platform === "darwin" && !!process.env.CI);
const real = test.skipIf(!here || !cargo);
const OURS = /^(CARGO_(?!HOME$)|RUSTC|RUSTFLAGS)/;

test("where the proof is asked for, cargo is there", () => {
  if (process.env.TOPICS_REQUIRE_CARGO_PROOF) expect(cargo && here).toBeTruthy();
});

let root: string;
let checkouts: string[];
let saved: [string, string | undefined][];
beforeAll(() => {
  saved = Object.entries(process.env).filter(([k]) => OURS.test(k) || k === "CARGO_HOME");
  for (const [k] of saved) if (k !== "CARGO_HOME") delete process.env[k];
});
afterAll(() => { for (const [k, v] of saved) process.env[k] = v; });
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "rust-builds-")));
  process.env.CARGO_HOME = join(root, "cargo-home");
  mkdirSync(process.env.CARGO_HOME);
  checkouts = [];
});
afterEach(() => {
  delete process.env.CARGO_HOME;
  delete process.env.CARGO_TARGET_DIR;
  rmSync(root, { recursive: true, force: true });
});

function put(path: string, text = "precious"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** A crate whose build waits `building` seconds and whose program lives `living`. */
function crate(name: string, building = 0, living = 0): string {
  const dir = join(root, name);
  put(join(dir, "Cargo.toml"), '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n');
  put(join(dir, "src", "main.rs"), `fn main() { println!("ready"); std::thread::sleep(std::time::Duration::from_secs(${living})); }\n`);
  put(join(dir, "build.rs"), `fn main() { println!("cargo:rerun-if-changed=build.rs"); std::thread::sleep(std::time::Duration::from_secs(${building})); }\n`);
  checkouts.push(dir);
  return dir;
}
const build = (dir: string, ...more: string[]) =>
  Bun.spawn(["cargo", "build", "--offline", ...more], { cwd: dir, stdout: "ignore", stderr: "pipe", env: { ...process.env } });
async function built(dir: string, ...more: string[]): Promise<void> {
  const child = build(dir, ...more);
  const said = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(said);
}

/** The commands of the other runs of a shared test machine are left out; what is held is the real reading. */
async function heldNow(): Promise<MachineUse | null> {
  const use = await readMachineUse();
  return use && { ...use, commands: [] };
}
/** By default the clock is past the quiet hours. */
function service(over: Partial<Parameters<typeof createDiskSpaceService>[0]> = {}) {
  return createDiskSpaceService({
    dataDir: join(root, "data"), lowBelowGb: () => 30, readUse: heldNow, now: () => Date.now() + (RUST_QUIET_HOURS + 1) * HOUR,
    entries: spaceEntries({ mediaDir: join(root, "media"), tempFolders: () => [], rust: { checkouts: () => checkouts, shared: () => [], packageDir: join(root, "empty") } })
      .filter((e) => e.id === "rust-builds"),
    ...over,
  });
}
async function clear(space = service()) {
  const answer = space.clearNow("rust-builds");
  while (space.state().measuring) await Bun.sleep(10);
  return answer === "started" ? space.state().log[0]! : { result: answer, freedBytes: 0 };
}

describe("a build folder in use, or not Cargo's alone, stays", () => {
  real("1. during a build: the folder stays and the build ends well", async () => {
    const dir = crate("a", 8);
    const child = build(dir);
    // A cold cargo can take many seconds before the folder is there: wait for it, not for a fixed time.
    const started = join(dir, "target", "debug", "build");
    const deadline = Date.now() + 60_000;
    while (!existsSync(started) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
    expect(existsSync(started)).toBe(true);
    expect(await clear()).toMatchObject({ result: "in-use", freedBytes: 0 });
    expect(await child.exited).toBe(0);
    expect(existsSync(join(dir, "target", "debug", "app"))).toBe(true);
  }, 120_000);

  real("2. built within the quiet hours; the person may choose fewer or more", async () => {
    const dir = crate("a");
    await built(dir);
    const later = (hours: number) => service({ now: () => Date.now() + hours * HOUR });
    expect(await clear(later(RUST_QUIET_HOURS - 1))).toMatchObject({ result: "used-recently", freedBytes: 0 });
    const space = later(RUST_QUIET_HOURS + 1);
    expect(space.setQuietHours("rust-builds", 24)).toBe("saved");
    expect(await clear(space)).toMatchObject({ result: "used-recently" });
    // Also after a restart.
    expect(await clear(later(RUST_QUIET_HOURS + 1))).toMatchObject({ result: "used-recently" });
    expect(existsSync(join(dir, "target", "debug", "app"))).toBe(true);
  }, 120_000);

  real("3. a program of it is running, under another name", async () => {
    const dir = crate("a", 0, 60);
    await built(dir);
    const child = Bun.spawn(["bash", "-c", `exec -a another-name "${join(dir, "target", "debug", "app")}"`], { stdout: "pipe" });
    try {
      await child.stdout.getReader().read();
      expect(await clear()).toMatchObject({ result: "in-use", freedBytes: 0 });
      expect(existsSync(join(dir, "target", "debug", "app"))).toBe(true);
    } finally { child.kill("SIGKILL"); await child.exited; }
  }, 120_000);

  real("4. a person's file among Cargo's", async () => {
    const dir = crate("a");
    await built(dir);
    const own = put(join(dir, "target", "debug", "notes.txt"));
    expect(await clear()).toMatchObject({ result: "shown-only", freedBytes: 0 });
    expect(existsSync(own)).toBe(true);
    expect(existsSync(join(dir, "target", "debug", "app"))).toBe(true);
  }, 120_000);

  real("5. a configuration that points to a project, with a debug folder of its own", async () => {
    const own = put(join(root, "project", "debug", "deps", "mine.txt"));
    process.env.CARGO_TARGET_DIR = join(root, "project");
    expect(await clear()).toMatchObject({ result: "shown-only", freedBytes: 0 });
    expect(existsSync(own)).toBe(true);
  }, 120_000);
});

describe("a build folder at rest goes, and nothing else", () => {
  real("6. through a link, with intermediate files configured elsewhere: release and that folder stay", async () => {
    const dir = crate("a");
    await built(dir);
    await built(dir, "--release");
    const elsewhere = put(join(root, "elsewhere", "debug", "precious"));
    put(join(root, "cargo-home", "config.toml"), `[build]\nbuild-dir = "${join(root, "elsewhere")}"\n`);
    symlinkSync(join(dir, "target"), join(root, "link"));
    process.env.CARGO_TARGET_DIR = join(root, "link");
    const line = await clear();
    expect(line).toMatchObject({ result: "cleared", folders: { cleared: 1 } });
    expect(line.freedBytes).toBeGreaterThan(0);
    expect(existsSync(join(dir, "target", "debug"))).toBe(false);
    expect(existsSync(join(dir, "target", "release", "app"))).toBe(true);
    expect(existsSync(elsewhere)).toBe(true);
  }, 120_000);

  real("7. the next build starts from nothing and ends well", async () => {
    const dir = crate("a");
    await built(dir);
    expect(await clear()).toMatchObject({ result: "cleared" });
    await built(dir);
    expect(existsSync(join(dir, "target", "debug", "app"))).toBe(true);
  }, 120_000);

  real("8. a build that arrives during the clearing waits, then ends well", async () => {
    const dir = crate("a");
    await built(dir);
    let waiting: ReturnType<typeof build> | null = null;
    const line = await clear(service({
      // The lock is in hand here: the build that starts now finds it taken.
      readUse: async () => {
        const use = await heldNow();
        waiting = build(dir);
        await Bun.sleep(3000);
        return use;
      },
    }));
    expect(line).toMatchObject({ result: "cleared" });
    const said = await new Response(waiting!.stderr).text();
    expect(await waiting!.exited).toBe(0);
    expect(said).toContain("Blocking");
    expect(existsSync(join(dir, "target", "debug", "app"))).toBe(true);
  }, 120_000);

  real("of several folders each is judged by itself, and the line counts them", async () => {
    const [resting, own] = [crate("a"), crate("b")];
    await built(resting);
    await built(own);
    put(join(own, "target", "debug", "notes.txt"));
    expect(await clear()).toMatchObject({ result: "cleared", folders: { cleared: 1, "shown-only": 1 } });
    expect(existsSync(join(resting, "target", "debug"))).toBe(false);
    expect(existsSync(join(own, "target", "debug", "app"))).toBe(true);
  }, 120_000);
});

/** What Cargo leaves, by hand: these cases run no cargo. */
function pretend(target: string): string {
  put(join(target, "CACHEDIR.TAG"), "Signature: x\n# This file is a cache directory tag created by cargo.\n");
  put(join(target, "debug", ".cargo-lock"), "");
  return put(join(target, "debug", "deps", "app-0123456789abcdef"));
}
const running = (outcome: "ok" | "missing" | "failed", calls: string[][] = []) => async (argv: string[]) => {
  calls.push(argv);
  return { outcome, stdout: "cargo 1.96.0" };
};
function pretendService(outcome: "ok" | "missing" | "failed", calls: string[][], readUse = async (): Promise<MachineUse | null> => ({ commands: [], heldPaths: [] })) {
  return service({
    run: running(outcome, calls), readUse,
    entries: spaceEntries({ mediaDir: root, tempFolders: () => [], rust: { checkouts: () => checkouts, shared: () => [], packageDir: join(root, "empty") } }, running(outcome))
      .filter((e) => e.id === "rust-builds"),
  });
}

describe("when something is missing nothing is touched, and it says why", () => {
  test("no cargo: the folders are measured and only shown", async () => {
    pretend(join(crate("a"), "target"));
    const calls: string[][] = [];
    const space = pretendService("missing", calls);
    await space.measureAll();
    expect(space.state().entries[0]).toMatchObject({ shownOnly: "tool-missing", limit: "brief-reads", quietHours: RUST_QUIET_HOURS });
    expect(space.state().entries[0]!.bytes).toBeGreaterThan(0);
    expect((await clear(space)).result).toBe("shown-only");
    expect(calls).toEqual([]);
  });

  test("cargo does not answer, live programs that cannot be read, no mark of Cargo, no lock file", async () => {
    const target = join(crate("a"), "target");
    const kept = pretend(target);
    const calls: string[][] = [];
    expect((await clear(pretendService("failed", calls))).result).toBe("tool-silent");
    expect((await clear(pretendService("ok", calls, async () => null))).result).toBe("use-unknown");
    // The mark of a cache, written by another tool.
    put(join(target, "CACHEDIR.TAG"), "Signature: x\n");
    expect((await clear(pretendService("ok", calls))).result).toBe("shown-only");
    pretend(target);
    rmSync(join(target, "debug", ".cargo-lock"));
    expect((await clear(pretendService("ok", calls))).result).toBe("shown-only");
    expect(calls).toEqual([]);
    expect(existsSync(kept)).toBe(true);
  });

  test("off until a person turns it on, and one used recently is asked again an hour later", async () => {
    const target = join(crate("a"), "target");
    pretend(target);
    const calls: string[][] = [];
    const space = pretendService("ok", calls);
    await space.measureAll();
    expect(space.state().entries[0]).toMatchObject({ auto: false });
    expect(await space.autoNext()).toBe(false);
    const soon = new Date(Date.now() + RUST_QUIET_HOURS * HOUR);
    utimesSync(join(target, "debug", "deps"), soon, soon);
    space.setAuto("rust-builds", true);
    await space.autoNext();
    expect(space.state().log[0]).toMatchObject({ result: "used-recently", freedBytes: 0 });
    expect(calls).toEqual([]);
  });
});

test("the folders are those of the known checkouts, the environment and Cargo's configuration", async () => {
  const repo = crate("repo");
  crate("repo/native/tool");
  checkouts = [repo];
  for (const argv of [["init", "-q"], ["add", "-A"]]) expect(Bun.spawnSync(["git", "-C", repo, ...argv], { env: gitEnv() }).exitCode).toBe(0);
  const wanted = ["repo/target", "repo/native/tool/target", "from-config", "from-home", "from-env", "shared"].map((d) => join(root, d));
  for (const dir of [...wanted, join(root, "repo", "stray", "target")]) mkdirSync(dir, { recursive: true });
  put(join(repo, "native", ".cargo", "config.toml"), '[build]\ntarget-dir = "../../from-config"\n');
  put(join(root, "cargo-home", "config.toml"), `[build]\ntarget-dir = "${join(root, "from-home")}"\n`);
  process.env.CARGO_TARGET_DIR = join(root, "from-env");
  const found = await buildFolders([repo, join(root, "gone")], [join(root, "shared"), join(root, "never-built")], join(root, "cargo-home"));
  expect(found.sort()).toEqual(wanted.sort());
});
