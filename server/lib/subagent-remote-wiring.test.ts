/**
 * What the wiring answers to an explicit `machine: "node"`: a node, or a refusal
 * that says why. Never a quiet child on this machine.
 *
 * @covers SUBAGENT-28
 * @covers SUBAGENT-42
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, initDatabase } from "../db";
import type { AppContext } from "../types";
import { createRemoteSubagentWiring, type RemoteRoad, type SpawnRemoteChildAttemptInput } from "./subagent-remote-wiring";

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function makeRepo(repo: string): void {
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "git@github.com:acme/repo.git");
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
}

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "subagent-remote-wiring-"));
  initDatabase(resolve(import.meta.dir, "../.."), root);
  makeRepo(join(root, "repo"));
});
afterEach(() => {
  try { closeDatabase(); } catch { /* best effort */ }
  rmSync(root, { recursive: true, force: true });
});

function wiring() {
  const runs: string[] = [];
  const ctx = {
    APP_DATA_DIR: join(root, "data"),
    machineStore: { list: () => [{ id: "pc", name: "PC", status: "online", baseUrl: "https://pc.local", slots: 8 }] },
  } as unknown as AppContext;
  const road = {
    baseUrlOf: () => "https://pc.local", tokenOf: () => "tok",
    createRun: async () => { runs.push("pc"); return { runId: "run-1" }; },
  } as unknown as RemoteRoad;
  return { runs, ...createRemoteSubagentWiring(ctx, () => road) };
}

function attempt(over: Partial<SpawnRemoteChildAttemptInput> = {}): SpawnRemoteChildAttemptInput {
  return {
    cwd: join(root, "repo"), prompt: "refactor a.txt", name: "a child", model: null, modelSource: "default",
    effort: null, agentType: null, runtimeReason: "default", parentSessionKey: "pty:parent", machine: "node", ...over,
  };
}

test("the refusal names the word that stopped the launch", async () => {
  const { trySpawnRemote, runs } = wiring();
  const result = await trySpawnRemote(attempt({ prompt: "tell me on WhatsApp what `gh pr checks` says" }));
  expect(result).toMatchObject({ ok: false });
  expect((result as { reason: string }).reason).toContain('"gh pr"');
  expect((result as { reason: string }).reason).toContain("GitHub CLI");
  expect(runs).toEqual([]);
});

test("an explicit node wins over a bare mention of something of this machine", async () => {
  for (const prompt of ["summarise the WhatsApp thread format", "document the ~/.claude layout", "screenshot wording in the docs"]) {
    const { trySpawnRemote, runs } = wiring();
    expect(await trySpawnRemote(attempt({ prompt }))).toMatchObject({ ok: true });
    expect(runs).toEqual(["pc"]);
  }
});

test("isolation:\"worktree\" with machine \"node\" starts there, with no checkout of this machine as its cwd", async () => {
  git(join(root, "repo"), "update-ref", "refs/remotes/origin/main", "HEAD");
  const { trySpawnRemote, runs } = wiring();
  const result = await trySpawnRemote(attempt({ isolation: "worktree" }));
  expect(result).toMatchObject({ ok: true, cwd: null, machine: "PC" });
  expect((result as { branch: string }).branch).toStartWith("topics-child-wt-");
  expect(runs).toEqual(["pc"]);
});

test("an isolated child needs origin's default branch: without one the refusal says so", async () => {
  const { trySpawnRemote, runs } = wiring();
  const result = await trySpawnRemote(attempt({ isolation: "worktree" }));
  expect(result).toMatchObject({ ok: false });
  expect((result as { reason: string }).reason).toContain("default branch");
  expect(runs).toEqual([]);
});

test("runtime \"claude-code\" with machine \"node\" is refused with its reason", async () => {
  const { trySpawnRemote } = wiring();
  const result = await trySpawnRemote(attempt({ runtime: "claude-code" }));
  expect((result as { reason: string }).reason).toContain("claude-code");
});

/** A spawn this machine cannot start now: whether it left for the node, and why it did not. */
async function blockedSpawn(cwd: string, prompt: string) {
  const { trySpawnRemote, runs } = wiring();
  let stayed = "";
  await trySpawnRemote(attempt({ cwd, prompt, machine: null, macBlocked: "too hot", onStayLocal: (why) => { stayed = why; } }));
  return { runs, stayed };
}

test("a file of the parent's checkout cited by its absolute path keeps the child here", async () => {
  const cwd = join(root, "repo");
  const { runs, stayed } = await blockedSpawn(cwd, `Query ${cwd}/data/topics.db and report.`);
  expect(runs).toEqual([]);
  expect(stayed).not.toBe("");
});

test("a file of a checkout under the home folder cited as ~/… keeps the child here", async () => {
  const home = mkdtempSync(join(homedir(), ".subagent-checkout-"));
  try {
    const cwd = join(home, "repo");
    makeRepo(cwd);
    const { runs, stayed } = await blockedSpawn(cwd, `Query ~${cwd.slice(homedir().length)}/data/topics.db and report.`);
    expect(runs).toEqual([]);
    expect(stayed).toContain("~/");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const path of ["$HOME/notes/a.md", "${HOME}/notes/a.md", "/Volumes/Backup/a.md", "/private/var/folders/ab/T/a.log"]) {
  test(`a mandate citing ${path} keeps the child here`, async () => {
    const { runs, stayed } = await blockedSpawn(join(root, "repo"), `Read ${path} and report.`);
    expect(runs).toEqual([]);
    expect(stayed).toContain("a folder of this machine");
  });
}
