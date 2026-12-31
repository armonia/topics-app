/**
 * What the wiring answers to an explicit `machine: "node"`: a node, or a refusal
 * that says why. Never a quiet child on this machine.
 *
 * @covers SUBAGENT-28
 * @covers SUBAGENT-42
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";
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

function wiring(tools: string[] = []) {
  const runs: string[] = [];
  const texts: string[] = [];
  const ctx = {
    APP_DATA_DIR: join(root, "data"),
    machineStore: { list: () => [{ id: "pc", name: "PC", status: "online", baseUrl: "https://pc.local", slots: 8, capabilities: { os: "linux", tools, secrets: [] } }] },
  } as unknown as AppContext;
  const road = {
    baseUrlOf: () => "https://pc.local", tokenOf: () => "tok",
    createRun: async ({ body }: { body: { text: string } }) => { runs.push("pc"); texts.push(body.text); return { runId: "run-1" }; },
  } as unknown as RemoteRoad;
  return { runs, texts, ...createRemoteSubagentWiring(ctx, () => road) };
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
async function blockedSpawn(cwd: string, prompt: string, over: Partial<SpawnRemoteChildAttemptInput> = {}, tools: string[] = []) {
  const { trySpawnRemote, runs, texts } = wiring(tools);
  let stayed = "";
  await trySpawnRemote(attempt({ cwd, prompt, machine: null, macBlocked: "too hot", onStayLocal: (why) => { stayed = why; }, ...over }));
  // The mandate as the node got it, without the answer rule appended to every one.
  return { runs, stayed, sent: texts[0]?.split("\n\n---\n")[0] };
}

/** A checkout under the home folder with the files a mandate may cite, removed afterwards. */
async function underHome(run: (cwd: string, tilde: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(homedir(), ".subagent-checkout-"));
  try {
    const cwd = join(home, "repo");
    makeRepo(cwd);
    mkdirSync(join(cwd, "data"));
    writeFileSync(join(cwd, ".gitignore"), "data/\n");
    writeFileSync(join(cwd, "data/topics.db"), "live\n");
    await run(cwd, `~${cwd.slice(homedir().length)}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("a versioned file cited by its absolute path leaves for the node, as a relative path", () => underHome(async (cwd, tilde) => {
  for (const [cited, sent] of [[`${cwd}/a.txt`, "a.txt"], [`${tilde}/a.txt:1`, "a.txt:1"], [`$HOME${tilde.slice(1)}/a.txt`, "a.txt"]]) {
    const result = await blockedSpawn(cwd, `Fix ${cited} and report.`);
    expect(result).toMatchObject({ runs: ["pc"], stayed: "", sent: `Fix ${sent} and report.` });
  }
  const whole = await blockedSpawn(cwd, `Work in ${cwd}. Read \`${cwd}/a.txt\`.`);
  expect(whole).toMatchObject({ runs: ["pc"], sent: "Work in ./. Read `a.txt`." });
}));

test("a new file not yet committed goes with the snapshot, so its path does not hold the child", () => underHome(async (cwd) => {
  writeFileSync(join(cwd, "new.txt"), "draft\n");
  expect((await blockedSpawn(cwd, `Review ${cwd}/new.txt.`)).runs).toEqual(["pc"]);
}));

test("the same mandate on a gitignored file stays here, and says which file", () => underHome(async (cwd) => {
  const result = await blockedSpawn(cwd, `Fix ${cwd}/data/topics.db and report.`);
  expect(result.runs).toEqual([]);
  expect(result.stayed).toContain(`${cwd}/data/topics.db`);
}));

test("one path the node does not get holds the child, whatever else it gets", () => underHome(async (cwd) => {
  symlinkSync(join(cwd, "data/topics.db"), join(cwd, "live.db"));
  // In the parent's index, but the snapshot is built from HEAD and skips it.
  writeFileSync(join(cwd, "data/forced.txt"), "x\n");
  git(cwd, "add", "-f", "data/forced.txt");
  for (const path of [`${cwd}/missing.txt`, `${cwd}/data/forced.txt`, `${cwd}/data`, `${cwd}/data/`, `${cwd}/live.db`, `${cwd}/../repo/a.txt`, `${cwd}/.git/config`]) {
    const result = await blockedSpawn(cwd, `Compare ${cwd}/a.txt with ${path} now.`);
    expect({ path, runs: result.runs }).toEqual({ path, runs: [] });
  }
}));

test("an isolated child gets origin's default branch: a file only the parent has holds it", () => underHome(async (cwd) => {
  git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(cwd, "new.txt"), "draft\n");
  expect((await blockedSpawn(cwd, `Fix ${cwd}/a.txt.`, { isolation: "worktree" })).sent).toBe("Fix a.txt.");
  expect((await blockedSpawn(cwd, `Fix ${cwd}/new.txt.`, { isolation: "worktree" })).runs).toEqual([]);
}));

test("an explicit node gets the parent's checkout as relative paths too", async () => {
  const cwd = join(root, "repo");
  const { trySpawnRemote, texts } = wiring();
  expect(await trySpawnRemote(attempt({ cwd, prompt: `Fix ${cwd}/a.txt.` }))).toMatchObject({ ok: true });
  expect(texts[0]).toStartWith("Fix a.txt.\n");
});

test("a file the checkout does not have, cited by its absolute path, keeps the child here", async () => {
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

/** A full machine and a mandate with browser words; `tools` is what the node reports. */
const browserSpawn = (prompt: string, tools: string[] = []) => blockedSpawn(join(root, "repo"), prompt, {}, tools);

test("a browser word inside a prohibition does not hold the child of a full machine", async () => {
  for (const prompt of ["Fix a.txt. Mai playwright sul Mac.", "Mai vitest o playwright sul Mac.", "Nessun browser.", "Do not open the browser."]) {
    expect({ prompt, runs: (await browserSpawn(prompt)).runs }).toEqual({ prompt, runs: ["pc"] });
  }
});

test("headless Playwright leaves for a node that has its browsers, and only for such a node", async () => {
  for (const prompt of ["Check the page with Playwright headless.", "Use a headless browser on a.txt."]) {
    expect((await browserSpawn(prompt, ["playwright-browsers"])).runs).toEqual(["pc"]);
    const without = await browserSpawn(prompt, ["playwright"]);
    expect(without.runs).toEqual([]);
    expect(without.stayed).toContain("Playwright's browsers");
  }
});

test("the browser pane, a login and the Mac's own browsers stay here whatever the node has", async () => {
  for (const prompt of ["apri il pannello con open_browser_pane", "usa request_login sul sito", "Playwright headless sulla sessione con login", "prova su Safari", "Nessun browser tranne Chrome del Mac"]) {
    expect({ prompt, runs: (await browserSpawn(prompt, ["playwright-browsers"])).runs }).toEqual({ prompt, runs: [] });
  }
});
