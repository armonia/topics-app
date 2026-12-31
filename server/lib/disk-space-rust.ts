/**
 * THE BUILD FOLDERS OF RUST: the `debug` part of every `target` Cargo made for a
 * project Topics knows. Same rule as `disk-space-target.ts`, one folder at a time.
 *
 * What is different here is who may be using it. Cargo locks the folder while it
 * builds, and `cargo clean` does NOT take that lock: run during a build, it breaks
 * it. So the lock is taken here and kept until the command has ended; a build that
 * arrives meanwhile waits, then starts from nothing.
 *
 * `release` is never touched: programs people installed run from there.
 * THE LIMIT: a program that opens a file of `debug`, reads it and closes it leaves
 * no sign. The quiet hours are what covers it, and the entry says so.
 */
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runBounded } from "../../scripts/lib/git/bounded-spawn";
import { onlyOurs, type ClearTarget, type Hold, type LeftAlone } from "./disk-space-target";

/** What Cargo writes at the top of `debug`. A built program stands next to its own `.d`; any other name is a person's. */
const CARGO_FOLDER = /^(\.fingerprint|build|deps|examples|incremental)$/;
const CARGO_LOCK = /^\.cargo-[a-z-]*lock$/;
const stem = (name: string) => name.replace(/\.(d|rlib|rmeta|a|so|dylib|dSYM|exe|pdb)$/, "");

/** The locks of `debug` and the time it was last built, or null when it is not certain to be Cargo's alone. */
async function readBuilt(debug: string): Promise<{ locks: string[]; lastBuilt: number } | null> {
  try {
    if (await realpath(debug) !== debug || !onlyOurs(await lstat(debug))) return null;
    if (!(await readFile(join(dirname(debug), "CACHEDIR.TAG"), "utf8")).includes("created by cargo")) return null;
    const entries = await readdir(debug, { withFileTypes: true });
    const built = new Set(entries.filter((e) => e.isFile() && e.name.endsWith(".d")).map((e) => stem(e.name)));
    const locks: string[] = [];
    let lastBuilt = (await lstat(debug)).mtimeMs;
    for (const e of entries) {
      const path = join(debug, e.name);
      if (CARGO_LOCK.test(e.name) && e.isFile()) locks.push(path);
      else if (CARGO_FOLDER.test(e.name) && e.isDirectory()) lastBuilt = Math.max(lastBuilt, (await lstat(path)).mtimeMs);
      // On macOS a program's `.dSYM` is a link into `deps`: the command removes the link, not what it points to.
      else if (!built.has(stem(e.name))) return null;
    }
    return locks.length > 0 ? { locks, lastBuilt } : null;
  } catch { return null; }
}

let flock: ((fd: number) => boolean) | null | undefined;
/** Takes the lock Cargo takes, without waiting. Null when this system cannot. */
function lockCall(): typeof flock {
  if (flock !== undefined) return flock;
  try {
    const lib = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    const EXCLUSIVE_NOW = 2 | 4;
    flock = (fd) => lib.symbols.flock(fd, EXCLUSIVE_NOW) === 0;
  } catch { flock = null; }
  return flock;
}

/** Everything is read again with the lock in hand: what was true when the folder was measured may no longer be. */
async function hold(debug: string, quietMs: number, now: number): Promise<Hold | LeftAlone> {
  const take = lockCall();
  if (!take) return "use-unknown";
  const before = await readBuilt(debug);
  if (!before) return "shown-only";
  const open: number[] = [];
  const release = () => { for (const fd of open.splice(0)) closeSync(fd); };
  try {
    for (const path of before.locks) {
      const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
      open.push(fd);
      if (!take(fd)) { release(); return "in-use"; }
    }
  } catch { release(); return "use-unknown"; }
  const held = await readBuilt(debug);
  if (!held || held.locks.join() !== before.locks.join()) { release(); return "in-use"; }
  if (now - held.lastBuilt < quietMs) { release(); return "used-recently"; }
  return { files: held.locks, release };
}

/** `cargo clean` wants a package to speak for: an empty one, so no project's own settings are read. */
export function emptyPackage(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const manifest = join(dir, "Cargo.toml");
  writeFileSync(manifest, '[package]\nname = "empty"\nversion = "0.0.0"\nedition = "2021"\n[lib]\npath = "lib.rs"\n[workspace]\n');
  writeFileSync(join(dir, "lib.rs"), "");
  return manifest;
}

/** The `debug` of the build folder at `named`, or null when it cannot be shown to be Cargo's. */
export async function rustTarget(named: string, manifest: string): Promise<ClearTarget | null> {
  try {
    const target = await realpath(named);
    const dir = join(target, "debug");
    if (!(await readBuilt(dir))) return null;
    return {
      dir,
      env: {},
      // The configuration may keep the intermediate files elsewhere, in a folder nobody checked: both are named.
      argv: ["cargo", "clean", "--offline", "--profile", "dev", "--manifest-path", manifest,
        "--target-dir", target, "--config", `build.build-dir=${JSON.stringify(target)}`],
      hold: (quietMs, now) => hold(dir, quietMs, now),
    };
  } catch { return null; }
}

/** `build.target-dir` of one Cargo configuration folder; a relative one starts from the folder that contains `.cargo`. */
function configuredTarget(cargoDir: string, base: string): string | null {
  for (const name of ["config", "config.toml"]) {
    try {
      const parsed = Bun.TOML.parse(readFileSync(join(cargoDir, name), "utf8")) as { build?: { "target-dir"?: unknown } };
      const dir = parsed.build?.["target-dir"];
      if (typeof dir === "string" && dir !== "") return isAbsolute(dir) ? dir : resolve(base, dir);
    } catch { /* not there, or not readable: Cargo says so to whoever builds */ }
  }
  return null;
}

/** The folders of a checkout that hold a `Cargo.toml`, from git's own index: the disk is not walked. */
async function crateFolders(root: string): Promise<string[]> {
  const listed = await runBounded(["git", "-C", root, "ls-files", "-z", "--", ":(glob)**/Cargo.toml"], { timeoutMs: 10_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  const found = listed.exitCode === 0 ? listed.stdout.split("\0").filter(Boolean).map((f) => dirname(join(root, f))) : [];
  return [root, ...found];
}

/**
 * Every place Cargo may have put a build folder: beside each `Cargo.toml` of the known checkouts, in the folder
 * the environment or a Cargo configuration names, and in the shared ones Topics gives its agents.
 */
export async function buildFolders(roots: readonly string[], shared: readonly string[], cargoHome: string): Promise<string[]> {
  const named = new Set<string>(shared);
  for (const variable of ["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"]) {
    const dir = process.env[variable];
    if (dir && isAbsolute(dir)) named.add(dir);
  }
  const general = configuredTarget(cargoHome, dirname(cargoHome));
  if (general) named.add(general);
  const seen = new Set<string>();
  for (const root of roots) {
    for (const crate of await crateFolders(root)) {
      named.add(join(crate, "target"));
      for (let dir = crate; !seen.has(dir); dir = dirname(dir)) {
        seen.add(dir);
        const configured = configuredTarget(join(dir, ".cargo"), dir);
        if (configured) named.add(configured);
      }
    }
  }
  const real = new Set<string>();
  for (const dir of named) {
    try { real.add(await realpath(dir)); } catch { /* never built */ }
  }
  return [...real];
}
