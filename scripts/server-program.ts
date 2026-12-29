#!/usr/bin/env bun
/**
 * The Rust server of each release. A program belongs to a key (the git trees it is built
 * from, server-program-key.sh), says its own (`topics-server-rs --program`), and is kept in
 * `~/.topics/server-rs/<key>/`, past the seven days CI keeps an artifact. On a Mac with a
 * signing identity it is signed when it is installed (server-program-signature.ts) and runs
 * from `~/.topics/server-rs/run/`, so that the firewall sees one application across versions.
 *
 * `~/.topics/server-rs/versions.json` remembers the programs that passed the health check and
 * the ones that failed it: a program that fails gives way to the one that worked before.
 *
 *   ensure <repo> <rev>       the program of <rev>, downloaded from a «Rust server» run of the
 *                             same key with green jobs for this system, when it is not here yet. Never compiles.
 *   path <tree>               the program the supervisor may run on <tree>
 *   pick <tree>               the program to launch now and the tree to launch it on (two
 *                             lines): that of <tree>, or else the previous one that worked
 *   roots                     the folders of the versions that worked (release.sh keeps them)
 *   prune <repo> <releases>   forgets the programs no release folder needs
 *
 * `ensure`, `path` and `pick` print the program and exit 0, or print what is missing and exit 1.
 */
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { topicsHome } from "../server/services/daemon-state";
import { hasStableSignature, signingIdentity, signProgram } from "./server-program-signature";

export const BINARY_NAME = "topics-server-rs";
const WORKFLOW = "server-rs.yml";
const KEY = /^[0-9a-f]{40}$/;

/** What `.github/workflows/server-rs.yml` calls the build of each system. */
const ARTIFACTS: Record<string, string> = {
  "darwin-arm64": "topics-server-rs-macOS-arm64",
  "darwin-x64": "topics-server-rs-macOS",
  "linux-x64": "topics-server-rs-Linux",
};

/**
 * The jobs of server-rs.yml a release needs green besides the build of its own
 * system: the tests on Linux and the two contracts. A red or lost Windows or
 * other Mac build holds no release back on this machine.
 */
export const JOBS_EVERY_SYSTEM_NEEDS = ["build (ubuntu-latest)", "contract (with-bun)", "contract (without-bun)"];

/** The job that compiles the program of each system (the Linux artifact is uploaded by the contract). */
export const BUILD_JOBS: Record<string, string> = {
  "darwin-arm64": "build (macos arm64)",
  "darwin-x64": "build (macos-latest)",
  "linux-x64": "build (ubuntu-latest)",
};

const programsDir = () => join(topicsHome(), "server-rs");
const programAt = (key: string) => join(programsDir(), key, BINARY_NAME);
/** Not `server-rs/<BINARY_NAME>`: server-engine.ts removes that one, a supervisor of before would run it. */
const fixedProgram = () => join(programsDir(), "run", BINARY_NAME);

/** Throws when the key cannot be read: no key, no program. */
export function treeKey(tree: string, rev = "HEAD"): string {
  const out = spawnSync("bash", [join(import.meta.dir, "server-program-key.sh"), tree, rev], { encoding: "utf8" });
  const key = (out.stdout ?? "").trim();
  if (out.status !== 0 || !KEY.test(key)) throw new Error(`no program key for ${rev} in ${tree}`);
  return key;
}

/** `null` when the program does not say: one built before it carried its key. */
function keyOf(binary: string): string | null {
  const env = { ...process.env, TOPICS_RUST_SOLO: "" };
  const out = spawnSync(binary, ["--program"], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", env });
  try {
    return (JSON.parse(out.stdout) as { key: string | null }).key;
  } catch {
    return null;
  }
}

function refuseOther(binary: string, key: string): void {
  const said = keyOf(binary);
  if (said !== key) throw new Error(`the Rust program was built for key ${said?.slice(0, 10) ?? "unknown"}, the release needs ${key.slice(0, 10)}`);
}

function sync(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const fresh = `${path}.${process.pid}.tmp`;
  writeFileSync(fresh, JSON.stringify(value));
  sync(fresh);
  renameSync(fresh, path);
}

/**
 * Keeps `binary` as the program of `key`, once it has said that key itself. It is judged as it
 * came, before the signature changes its bytes, and once more after.
 */
export function install(binary: string, key: string): string {
  if (!existsSync(binary)) throw new Error(`no binary at ${binary}`);
  const target = programAt(key);
  mkdirSync(dirname(target), { recursive: true });
  // The rename puts a whole file in place, also under a server that is running the old one.
  const fresh = `${target}.${process.pid}.tmp`;
  try {
    copyFileSync(binary, fresh);
    chmodSync(fresh, 0o755);
    refuseOther(fresh, key);
    const identity = signingIdentity();
    if (identity) signProgram(fresh, identity, (signed) => refuseOther(signed, key));
    // On the disk before it takes the name: a power cut must not leave an empty program.
    sync(fresh);
    renameSync(fresh, target);
  } finally {
    rmSync(fresh, { force: true });
  }
  return target;
}

/**
 * Where a signed program runs from: the firewall keeps the path beside the signature. A real
 * file, because macOS resolves a link to the folder of the key. An unsigned one stays where it
 * is: another hash in a known place would still be another application.
 */
function atFixedPath(program: string): string {
  if (!hasStableSignature(program)) return program;
  const fixed = fixedProgram();
  if (spawnSync("cmp", ["-s", program, fixed]).status === 0) return fixed;
  const fresh = `${fixed}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(fixed), { recursive: true });
    copyFileSync(program, fresh, constants.COPYFILE_FICLONE);
    chmodSync(fresh, 0o755);
    renameSync(fresh, fixed);
    return fixed;
  } catch (error) {
    console.error(`the Rust program runs from ${program}: ${(error as Error).message}`);
    return program;
  } finally {
    rmSync(fresh, { force: true });
  }
}

/** The program to run on `tree`; throws when it is missing or was built for another key. */
function programOf(tree: string): string {
  const key = treeKey(tree);
  const program = programAt(key);
  if (!existsSync(program)) throw new Error(`no Rust program for key ${key.slice(0, 10)}`);
  refuseOther(program, key);
  return atFixedPath(program);
}

// ---- the versions that worked, to go back to ----

/** A program and the tree it ran on; `migrations` are the ones that tree held then. */
export interface Version { key: string; root: string; migrations: string[] }
interface Failed { key: string; root: string; reason: string; at: string }
interface Versions { good: Version[]; failed: Failed[] }

const versionsPath = () => join(programsDir(), "versions.json");
const runningPath = () => join(programsDir(), "running.json");
const GOOD_KEPT = 3;

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function versions(): Versions {
  const read = readJson<Partial<Versions>>(versionsPath());
  return { good: read?.good ?? [], failed: read?.failed ?? [] };
}

const same = (a: { key: string; root: string }, b: { key: string; root: string }) => a.key === b.key && a.root === b.root;

/**
 * A program that never worked anywhere is broken on every tree. One that did is only
 * refused on the tree it failed on (a release with a broken bundle, say).
 */
const isBad = (all: Versions, version: { key: string; root: string }) =>
  all.failed.some((f) => f.key === version.key && (f.root === version.root || !all.good.some((g) => g.key === f.key)));

const migrationsOf = (root: string) => readdirSync(join(root, "server/db/migrations")).filter((name) => name.endsWith(".sql"));

/**
 * Still launchable: the program is here, and so is its tree, with no migration it did not
 * hold then. The program refuses such a tree (server-rs `refuse_newer_checkout`); a
 * database that is ahead of it does not stop it.
 */
function usable(version: Version): boolean {
  try {
    const program = programAt(version.key);
    return existsSync(program) && migrationsOf(version.root).every((name) => version.migrations.includes(name)) && keyOf(program) === version.key;
  } catch {
    return false; // The tree is gone.
  }
}

/** The newest version that worked, is not `bad` and can still be launched. */
function previousOf(all: Versions, bad: { key: string; root: string }): Version | null {
  return all.good.find((v) => !same(v, bad) && !isBad(all, v) && usable(v)) ?? null;
}

export const fallbackFor = (bad: Version): Version | null => previousOf(versions(), bad);

/** What the supervisor launched last. */
export const lastLaunched = (): Version | null => readJson<Version>(runningPath());

export const isFailed = (version: Version): boolean => versions().failed.some((f) => same(f, version));

/** It passed the health check. */
export function markGood(version: Version): void {
  const all = versions();
  writeAtomic(versionsPath(), {
    good: [version, ...all.good.filter((g) => !same(g, version))].slice(0, GOOD_KEPT),
    failed: all.failed.filter((f) => !same(f, version)),
  });
}

export function markFailed(version: Version, reason: string): void {
  const all = versions();
  if (all.failed.some((f) => same(f, version))) return;
  const failed = { key: version.key, root: version.root, reason, at: new Date().toISOString() };
  writeAtomic(versionsPath(), { ...all, failed: [failed, ...all.failed].slice(0, 20) });
}

/** A switch asked by hand tries every program again. */
export function forgetFailures(): boolean {
  const all = versions();
  if (all.failed.length === 0) return false;
  writeAtomic(versionsPath(), { ...all, failed: [] });
  return true;
}

/**
 * The program to launch on `tree`: its own, or the previous one that worked, on the tree it
 * worked on. Throws when there is neither, which is when Bun is the last resort.
 */
export function pick(tree: string, note: (line: string) => void = () => {}): { program: string; root: string } {
  const all = versions();
  let why: string;
  let wanted = { key: "", root: tree };
  try {
    wanted = { key: treeKey(tree), root: tree };
    if (!isBad(all, wanted)) {
      const program = programOf(tree);
      writeAtomic(runningPath(), { ...wanted, migrations: migrationsOf(tree) });
      return { program, root: tree };
    }
    why = `the Rust program of key ${wanted.key.slice(0, 10)} failed: ${all.failed.find((f) => f.key === wanted.key)!.reason}`;
  } catch (error) {
    why = (error as Error).message;
  }
  const previous = previousOf(all, wanted);
  if (!previous) throw new Error(why);
  writeAtomic(runningPath(), previous);
  note(`previous Rust program ${previous.key.slice(0, 10)} on ${previous.root} (${why})`);
  return { program: atFixedPath(programAt(previous.key)), root: previous.root };
}

interface Run { id: number; head_sha: string; status: string; conclusion: string | null }

interface Job { name: string; status: string; conclusion: string | null }

const state = (of: { status: string; conclusion: string | null }) =>
  of.status === "completed" ? `ended ${of.conclusion}` : `is ${of.status}`;

/** The first job this machine needs that is not green, said as the log prints it; `null` when all are. */
function missingJob(repo: string, run: Run): string | null {
  if (run.conclusion === "success") return null;
  const system = `${process.platform}-${process.arch}`;
  const build = BUILD_JOBS[system];
  if (!build) return `CI builds no Rust program for ${process.platform} ${process.arch}`;
  const { jobs } = JSON.parse(gh(repo, ["api", `repos/{owner}/{repo}/actions/runs/${run.id}/jobs?per_page=100`])) as { jobs: Job[] };
  for (const name of new Set([build, ...JOBS_EVERY_SYSTEM_NEEDS])) {
    const job = jobs.find((j) => j.name === name);
    if (!job) return `${name} did not run`;
    if (job.conclusion !== "success") return `${name} ${state(job)}`;
  }
  return null;
}

function gh(repo: string, args: string[]): string {
  // From the repository: gh fills in {owner}/{repo} from its remote.
  const out = spawnSync("gh", args, { cwd: repo, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`gh ${args[0]} failed: ${(out.stderr || out.error?.message || `exit ${out.status}`).trim().split("\n").pop()}`);
  return out.stdout;
}

/**
 * The pushes to this repository only: a pull request can come from a fork, and what it
 * builds must never run here.
 */
function runsOf(repo: string, key: string): Run[] {
  const page = JSON.parse(gh(repo, ["api", `repos/{owner}/{repo}/actions/workflows/${WORKFLOW}/runs?event=push&per_page=100`])) as { workflow_runs: Run[] };
  return page.workflow_runs.filter((run) => {
    try {
      return treeKey(repo, run.head_sha) === key;
    } catch {
      return false; // A commit this repository never fetched.
    }
  });
}

function download(repo: string, run: Run, key: string): string {
  const artifact = ARTIFACTS[`${process.platform}-${process.arch}`];
  if (!artifact) throw new Error(`CI builds no Rust program for ${process.platform} ${process.arch}`);
  mkdirSync(programsDir(), { recursive: true });
  const dir = mkdtempSync(join(programsDir(), ".download-"));
  try {
    gh(repo, ["run", "download", String(run.id), "-n", artifact, "-D", dir]);
    const file = readdirSync(dir, { recursive: true, encoding: "utf8" }).find((path) => basename(path) === BINARY_NAME);
    if (!file) throw new Error(`${artifact} of run ${run.id} holds no ${BINARY_NAME}`);
    return install(join(dir, file), key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The program of `rev`, from the cache or from CI. Throws with what the release waits for. */
export function ensure(repo: string, rev: string): string {
  const key = treeKey(repo, rev);
  const kept = programAt(key);
  if (existsSync(kept) && keyOf(kept) === key) {
    // One installed before programs were signed, or before this machine had an identity.
    return !hasStableSignature(kept) && signingIdentity() ? install(kept, key) : kept;
  }
  const runs = runsOf(repo, key);
  let failure = "";
  const missing = new Map<number, string>();
  for (const run of runs) {
    const job = missingJob(repo, run);
    if (job) {
      missing.set(run.id, job);
      continue;
    }
    try {
      return download(repo, run, key);
    } catch (error) {
      failure ||= `run ${run.id} is green but its program cannot be taken: ${(error as Error).message}`;
    }
  }
  const name = `the Rust program of key ${key.slice(0, 10)}`;
  // A run still going may turn green: it says more than one that ended.
  const told = runs.find((r) => r.status !== "completed" && missing.has(r.id)) ?? (failure ? undefined : runs[0]);
  if (told) throw new Error(`${name}: «Rust server» run ${told.id} ${state(told)}, ${missing.get(told.id)}`);
  if (failure) throw new Error(`${name}: ${failure}`);
  throw new Error(`${name}: no «Rust server» run has built it yet`);
}

/** Every release folder keeps its program; one key that cannot be read keeps them all. */
function prune(repo: string, releases: string): void {
  if (!existsSync(programsDir())) return;
  const needed = new Set(readdirSync(releases).filter((name) => KEY.test(name)).map((sha) => treeKey(repo, sha)));
  // The way back, also when its release folder is gone.
  for (const version of [...versions().good, lastLaunched()]) if (version) needed.add(version.key);
  for (const key of readdirSync(programsDir())) {
    if (!KEY.test(key) || needed.has(key)) continue;
    rmSync(join(programsDir(), key), { recursive: true, force: true });
    console.log(`forgot the Rust program ${key.slice(0, 10)}`);
  }
}

if (import.meta.main) {
  const [command, tree, extra] = process.argv.slice(2);
  try {
    if (command === "ensure" && tree && extra) console.log(ensure(tree, extra));
    else if (command === "path" && tree) console.log(programOf(tree));
    else if (command === "pick" && tree) {
      // Two lines on stdout for the supervisor; what it should log goes to stderr.
      const picked = pick(tree, (line) => console.error(`[server-program] ${line}`));
      console.log(`${picked.program}\n${picked.root}`);
    } else if (command === "roots") {
      for (const version of versions().good) console.log(version.root);
    } else if (command === "prune" && tree && extra) prune(tree, extra);
    else throw new Error("usage: server-program.ts ensure <repo> <rev> | path <tree> | pick <tree> | roots | prune <repo> <releases>");
  } catch (error) {
    // On stdout: the caller writes it in its own log.
    console.log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
