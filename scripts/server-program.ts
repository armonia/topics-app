#!/usr/bin/env bun
/**
 * The Rust server of each release. A program belongs to a key (the git trees it is built
 * from, server-program-key.sh), says its own (`topics-server-rs --program`), and is kept in
 * `~/.topics/server-rs/<key>/`, past the seven days CI keeps an artifact. On a Mac with a
 * signing identity it is signed when it is installed (lib/server-program-signature.ts) and runs
 * from `~/.topics/server-rs/run/`, so that the firewall sees one application across versions.
 *
 *   ensure <repo> <rev>       the program of <rev>, downloaded from a «Rust server» run of the
 *                             same key with green jobs for this system, when it is not here yet. Never compiles.
 *   fetch <repo> <rev> <system> <folder>
 *                             the same for another system (`linux-x64`), left in <folder> as CI built it: for a
 *                             machine with no GitHub login, which asks it its key before keeping it (node-pool)
 *   prune <repo> <releases>   forgets the programs no release folder and no way back needs
 *
 * `ensure` and `fetch` print the program and exit 0, or print what is missing and exit 1.
 * Which of the kept programs the supervisor runs is server-way-back.ts.
 */
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { topicsHome } from "./lib/state/daemon-state";
import { hasStableSignature, signingIdentity, signProgram } from "./lib/server-program-signature";
import { healthyKeys } from "./server-way-back";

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
export const JOBS_EVERY_SYSTEM_NEEDS = ["build (ubuntu-latest)", "contract (without-bun)"];

/** The job that compiles the program of each system (the Linux artifact is uploaded by the contract). */
export const BUILD_JOBS: Record<string, string> = {
  "darwin-arm64": "build (macos arm64)",
  "darwin-x64": "build (macos-latest)",
  "linux-x64": "build (ubuntu-latest)",
};

const THIS_SYSTEM = `${process.platform}-${process.arch}`;

const programsDir = () => join(topicsHome(), "server-rs");
const programAt = (key: string) => join(programsDir(), key, BINARY_NAME);
/** Not `server-rs/<BINARY_NAME>`: the one fixed program of older versions was there. */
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

/** Is the program of `key` on this machine, and does it say that key? */
export function isHere(key: string): boolean {
  const program = programAt(key);
  return existsSync(program) && keyOf(program) === key;
}

/** Where the supervisor runs the program of `key` from. */
export function runPath(key: string): string {
  return atFixedPath(programAt(key));
}

interface Run { id: number; head_sha: string; status: string; conclusion: string | null }

interface Job { name: string; status: string; conclusion: string | null }

const state = (of: { status: string; conclusion: string | null }) =>
  of.status === "completed" ? `ended ${of.conclusion}` : `is ${of.status}`;

/** The first job `system` needs that is not green, said as the log prints it; `null` when all are. */
function missingJob(repo: string, run: Run, system: string): string | null {
  const build = BUILD_JOBS[system];
  if (!build) return `CI builds no Rust program for ${system}`;
  if (run.conclusion === "success") return null;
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

/** Downloads what `run` built for `system` into `dir`. */
function download(repo: string, run: Run, system: string, dir: string): string {
  const artifact = ARTIFACTS[system]!;
  gh(repo, ["run", "download", String(run.id), "-n", artifact, "-D", dir]);
  const file = readdirSync(dir, { recursive: true, encoding: "utf8" }).find((path) => basename(path) === BINARY_NAME);
  if (!file) throw new Error(`${artifact} of run ${run.id} holds no ${BINARY_NAME}`);
  return join(dir, file);
}

function downloadAndInstall(repo: string, run: Run, key: string): string {
  mkdirSync(programsDir(), { recursive: true });
  const dir = mkdtempSync(join(programsDir(), ".download-"));
  try {
    return install(download(repo, run, THIS_SYSTEM, dir), key);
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
  return fromCi(repo, key, THIS_SYSTEM, (run) => downloadAndInstall(repo, run, key));
}

/** What `take` makes of the first run of `key` that is green for `system`. Throws with what is waited for. */
function fromCi(repo: string, key: string, system: string, take: (run: Run) => string): string {
  const runs = runsOf(repo, key);
  let failure = "";
  const missing = new Map<number, string>();
  for (const run of runs) {
    const job = missingJob(repo, run, system);
    if (job) {
      missing.set(run.id, job);
      continue;
    }
    try {
      return take(run);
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

/**
 * Every release folder keeps its program, and so do the ones that passed a boot
 * check (the way back); one key that cannot be read keeps them all.
 */
function prune(repo: string, releases: string): void {
  if (!existsSync(programsDir())) return;
  const needed = new Set(readdirSync(releases).filter((name) => KEY.test(name)).map((sha) => treeKey(repo, sha)));
  for (const key of healthyKeys(topicsHome())) needed.add(key);
  for (const key of readdirSync(programsDir())) {
    if (!KEY.test(key) || needed.has(key)) continue;
    rmSync(join(programsDir(), key), { recursive: true, force: true });
    console.log(`forgot the Rust program ${key.slice(0, 10)}`);
  }
}

if (import.meta.main) {
  const [command, tree, extra, system, folder] = process.argv.slice(2);
  try {
    if (command === "ensure" && tree && extra) console.log(ensure(tree, extra));
    else if (command === "fetch" && tree && extra && system && folder)
      console.log(fromCi(tree, treeKey(tree, extra), system, (run) => download(tree, run, system, folder)));
    else if (command === "prune" && tree && extra) prune(tree, extra);
    else throw new Error("usage: server-program.ts ensure <repo> <rev> | fetch <repo> <rev> <system> <folder> | prune <repo> <releases>");
  } catch (error) {
    // On stdout: the caller writes it in its own log.
    console.log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
