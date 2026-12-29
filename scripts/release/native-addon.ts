/**
 * postinstall: builds the native addon (native/topics_native.node) inside a release folder.
 *
 * WHY. `release.sh` used to copy the addon of the checkout, and nobody rebuilt that one:
 * from 15/10 to 29/12 every release ran the same file, without the disk scanner added
 * since. The server falls back in silence when an export is missing, so it never showed.
 *
 * WHY HERE. The `release.sh` already in production builds the next release, and what it
 * runs from the new tree is `bun install` (same reason as release-turn-host.ts). It copies
 * the old addon only where there is none, so the one built here wins. Anywhere else
 * (checkout, worktree, CI) this does nothing.
 *
 * The sources change a few times a month: the addon is kept under the hash of its sources,
 * a release with the same ones copies it, and the cargo folder goes away after a build.
 *
 * A build that fails, or an addon that does not load, fails the install and the release:
 * the one in service stays.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

/** What the addon is compiled from. native/disk is its only path dependency. */
const SOURCES = ["native/src", "native/disk", "native/build.rs", "native/Cargo.toml", "native/Cargo.lock", ".cargo"];
const KEPT = 3;

const tree = resolve(import.meta.dir, "..", "..");
const releases = process.env.TOPICS_RELEASES_DIR || join(homedir(), ".topics", "releases");
const store = join(releases, ".native-addon");
const addon = join(tree, "native", "topics_native.node");

const say = (text: string) => console.log(`[native-addon] ${text}`);

function fail(text: string): never {
  say(`NOT BUILT: ${text}`);
  process.exit(1);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Hash of the committed sources: a release folder is a clean worktree of one commit. */
function sourcesKey(): string {
  const listed = spawnSync("git", ["-C", tree, "ls-tree", "HEAD", ...SOURCES], { encoding: "utf8" });
  if (listed.status !== 0 || !listed.stdout) fail(`git cannot list the sources: ${listed.stderr}`);
  return createHash("sha256").update(listed.stdout).digest("hex");
}

/** Aside, then renamed: a reader never sees half a file. */
function install(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, `${to}.new`);
  renameSync(`${to}.new`, to);
}

/** In a process of its own: an addon that crashes while loading must not take the install with it. */
function loadError(path: string): string | null {
  const code = "const m = require(process.env.ADDON); if (Object.keys(m).length === 0) throw new Error('no exports')";
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, ADDON: path } });
  return r.status === 0 ? null : (r.stderr || `exit ${r.status ?? r.signal}`).trim().slice(-600);
}

function compile(): string {
  const target = join(store, "target");
  const cargo = Bun.which("cargo") ?? join(homedir(), ".cargo", "bin", "cargo");
  const command = process.env.TOPICS_NATIVE_ADDON_BUILD_CMD || `"${cargo}" build --release --locked -j 4 --manifest-path native/Cargo.toml`;
  // Waits its turn like any heavy command of the machine; starts anyway when Topics is off.
  const built = spawnSync(process.execPath, [join(tree, "scripts", "heavy-slot.ts"), "native addon", "--", command], {
    cwd: tree,
    stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: target },
  });
  const library = join(target, "release", process.platform === "darwin" ? "libtopics_native.dylib" : "libtopics_native.so");
  if (built.status !== 0) fail(`the build exited ${built.status ?? built.signal}`);
  if (!existsSync(library)) fail(`the build exited 0 but left no ${library}`);
  return library;
}

function main() {
  const started = Date.now();
  const kept = join(store, `${sourcesKey()}.node`);
  const reuse = existsSync(kept);
  install(reuse ? kept : compile(), addon);
  const broken = loadError(addon);
  if (broken) {
    rmSync(addon, { force: true });
    // Not kept either: the next release builds it again instead of failing on the same file.
    rmSync(kept, { force: true });
    fail(`the addon does not load: ${broken}`);
  }
  if (reuse) {
    utimesSync(kept, new Date(), new Date());
    say("same sources as an earlier release, copied");
    return;
  }
  install(addon, kept);
  rmSync(join(store, "target"), { recursive: true, force: true });
  const old = readdirSync(store)
    .filter((name) => name.endsWith(".node"))
    .sort((a, b) => statSync(join(store, b)).mtimeMs - statSync(join(store, a)).mtimeMs)
    .slice(KEPT);
  for (const name of old) rmSync(join(store, name), { force: true });
  say(`built in ${Math.round((Date.now() - started) / 1000)}s`);
}

// A tree without the crate has nothing to build.
if (process.platform !== "win32" && real(dirname(tree)) === real(releases) && existsSync(join(tree, "native", "Cargo.toml"))) main();
