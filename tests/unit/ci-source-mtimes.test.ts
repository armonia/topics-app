/**
 * The Mac build of the Rust server keeps our own crates from the cache: an
 * unchanged source gets back the mtime the cached build saw, a changed one never
 * does. The second half is the one that matters: a changed file stamped old is a
 * release that ships the previous program under the new program key.
 *
 * @covers RUSTSRV-11
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const SCRIPT = join(ROOT, "scripts/ops/ci-source-mtimes.py");
const repo = mkdtempSync(join(tmpdir(), "source-mtimes-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));

function run(command: string, args: string[]): void {
  const out = spawnSync(command, args, { cwd: repo, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${out.stderr}`);
}

const git = (...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args]);

function write(path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

function commit(): void {
  git("add", "-A");
  git("commit", "-qm", "c");
}

/** What a fresh checkout does to every path: stamps it with the time of the run. */
function stamp(seconds: number, paths: string[]): void {
  for (const path of paths) utimesSync(join(repo, path), seconds, seconds);
}

const mtime = (path: string) => Math.round(statSync(join(repo, path)).mtimeMs / 1000);
const restore = () => run("python3", [SCRIPT, "target/source-mtimes.json"]);

const PATHS = ["a/same.rs", "b/edited.rs", "a", "b"];

test("an unchanged path keeps the cached build's mtime, a changed one stays newer", () => {
  git("init", "-q");
  write(".gitignore", "target/\n");
  write("a/same.rs", "fn same() {}\n");
  write("b/edited.rs", "fn before() {}\n");
  commit();
  stamp(1_000_000, PATHS);
  restore();

  write("b/edited.rs", "fn after() {}\n");
  commit();
  stamp(2_000_000, PATHS);
  restore();

  expect([mtime("a/same.rs"), mtime("a")]).toEqual([1_000_000, 1_000_000]);
  // The directory too: a build script that watches it must run again.
  expect([mtime("b/edited.rs"), mtime("b")]).toEqual([2_000_000, 2_000_000]);
});

test("an edit not committed, or a new file, is never stamped old", () => {
  write("b/edited.rs", "fn dirty() {}\n");
  write("a/untracked.rs", "\n");
  stamp(3_000_000, [...PATHS, "a/untracked.rs"]);
  restore();

  expect([mtime("b/edited.rs"), mtime("b"), mtime("a")]).toEqual([3_000_000, 3_000_000, 3_000_000]);
  expect(mtime("a/same.rs")).toBe(1_000_000);
});

test("the Mac job stamps the sources after the cache is back and before it builds", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/server-rs.yml"), "utf8");
  const job = workflow.split(/^ {2}macos-arm64:$/m)[1]!.split(/^ {2}contract:$/m)[0]!;
  const order = ["actions/cache/restore@", "scripts/ops/ci-source-mtimes.py", "cargo build --release", "actions/cache/save@"]
    .map((part) => job.indexOf(part));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect([...order].sort((x, y) => x - y)).toEqual(order);
});

test("no pull request run saves a rust-cache entry of the Rust server", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/server-rs.yml"), "utf8");
  const steps = workflow.split(/^ {6}- /m).filter((step) => step.startsWith("uses: Swatinem/rust-cache@"));
  expect(steps.length).toBeGreaterThan(0);
  for (const step of steps) expect(step).toContain("save-if: ${{ github.event_name == 'push' }}");
});
