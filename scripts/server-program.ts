#!/usr/bin/env bun
/**
 * The Rust server of each release. A program belongs to a key (the git trees it is built
 * from, server-program-key.sh), says its own (`topics-server-rs --program`), and is kept in
 * `~/.topics/server-rs/<key>/`, past the seven days CI keeps an artifact.
 *
 *   ensure <repo> <rev>       the program of <rev>, downloaded from the green «Rust server» run
 *                             of the same key when it is not here yet. Never compiles.
 *   path <tree>               the program the supervisor may run on <tree>
 *   prune <repo> <releases>   forgets the programs no release folder needs
 *
 * `ensure` and `path` print the program and exit 0, or print what is missing and exit 1.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { topicsHome } from "../server/services/daemon-state";

export const BINARY_NAME = "topics-server-rs";
const WORKFLOW = "server-rs.yml";
const KEY = /^[0-9a-f]{40}$/;

/** What `.github/workflows/server-rs.yml` calls the build of each system. */
const ARTIFACTS: Record<string, string> = {
  "darwin-arm64": "topics-server-rs-macOS-arm64",
  "darwin-x64": "topics-server-rs-macOS",
  "linux-x64": "topics-server-rs-Linux",
};

const programsDir = () => join(topicsHome(), "server-rs");
const programAt = (key: string) => join(programsDir(), key, BINARY_NAME);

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

/** Keeps `binary` as the program of `key`, once it has said that key itself. */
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
    renameSync(fresh, target);
  } finally {
    rmSync(fresh, { force: true });
  }
  return target;
}

/** The program to run on `tree`; throws when it is missing or was built for another key. */
function programOf(tree: string): string {
  const key = treeKey(tree);
  const program = programAt(key);
  if (!existsSync(program)) throw new Error(`no Rust program for key ${key.slice(0, 10)}`);
  refuseOther(program, key);
  return program;
}

interface Run { id: number; head_sha: string; status: string; conclusion: string | null }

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
  if (existsSync(kept) && keyOf(kept) === key) return kept;
  const runs = runsOf(repo, key);
  let failure = "";
  for (const run of runs.filter((r) => r.conclusion === "success")) {
    try {
      return download(repo, run, key);
    } catch (error) {
      failure ||= `run ${run.id} is green but its program cannot be taken: ${(error as Error).message}`;
    }
  }
  const name = `the Rust program of key ${key.slice(0, 10)}`;
  const going = runs.find((r) => r.status !== "completed");
  if (going) throw new Error(`${name}: «Rust server» run ${going.id} is ${going.status}`);
  if (failure) throw new Error(`${name}: ${failure}`);
  if (runs[0]) throw new Error(`${name}: «Rust server» run ${runs[0].id} ended ${runs[0].conclusion}`);
  throw new Error(`${name}: no «Rust server» run has built it yet`);
}

/** Every release folder keeps its program; one key that cannot be read keeps them all. */
function prune(repo: string, releases: string): void {
  if (!existsSync(programsDir())) return;
  const needed = new Set(readdirSync(releases).filter((name) => KEY.test(name)).map((sha) => treeKey(repo, sha)));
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
    else if (command === "prune" && tree && extra) prune(tree, extra);
    else throw new Error("usage: server-program.ts ensure <repo> <rev> | path <tree> | prune <repo> <releases>");
  } catch (error) {
    // On stdout: the caller writes it in its own log.
    console.log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
