/**
 * The default cleanup removes a folder only when it is saved in full. One case per protection, on
 * real git with a remote: the folder that has nothing to lose goes, and each single thing it could
 * lose, or each read that fails, keeps it. Then the four timed roads, asked for real.
 *
 * @covers WORKTREE-09, WORKTREE-22
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { readServerSource } from "../../tests/helpers/server-source";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import type { AppContext, Worktree } from "../types";
import { cardEvidenceDir, onTaskClosed } from "./card-close";
import { announceCleanup } from "./cleanup-announce";
import { probeResumeGit, resolveCarriedWorktree } from "./task-dispatcher-carryover";
import { freshDb, PID, svc } from "./tasks-test-db";
import { reviveAgentWorktree } from "./worktree-for-agent";
import { createCleanupGate, type CleanupRoad } from "./cleanup-gate";
import { hasTrash, moveToTrashDir } from "../../scripts/lib/git/trash";
import { cleanupMode, recordServerEnvMode, worktreeGcModeLoosens } from "./worktree-gc-mode";
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";
import type { ProjectStore } from "./project-store";
import { createWorktreeGcRunner, type WorktreeGcDeps } from "./worktree-gc-runner";
import { createWorktreeManager } from "./worktree-manager";
import { runSessionReapRound } from "./worktree-session-reap";
import { readLockOffDisk } from "./worktree-owner";
import type { WorktreeStore } from "./worktree-store";

setDefaultTimeout(slackMs(60_000));

let root: string, repo: string, wt: string, reports: string, db: Database;
const savedRoot = process.env.TOPICS_WORKTREES_DIR;
const HOUR = 3_600_000;

function git(cwd: string, ...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim() };
}
const commit = (cwd: string, message: string): string => {
  expect(git(cwd, "commit", "-q", "--allow-empty", "-m", message).code).toBe(0);
  return git(cwd, "rev-parse", "HEAD").out;
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "gc-saved-")));
  repo = join(root, "repo");
  wt = join(root, "worktrees", "proj", "wt");
  reports = join(root, "reports");
  process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");
  mkdirSync(join(root, "worktrees", "proj"), { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "init", "-q", "-b", "main", "repo");
  writeFileSync(join(repo, ".gitignore"), ".env\nnode_modules/\nout/\nbuild/\n*.log\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  commit(repo, "base");
  git(repo, "remote", "add", "origin", join(root, "origin.git"));
  expect(git(repo, "push", "-q", "-u", "origin", "main").code).toBe(0);
  expect(git(repo, "worktree", "add", "-q", "-b", "topics/own", wt, "main").code).toBe(0);
  commit(wt, "published work");
  expect(git(wt, "push", "-q", "origin", "topics/own").code).toBe(0);
  db = new Database(":memory:");
  db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, abs_path TEXT, branch_name TEXT, mode TEXT, archived_checkout_ref TEXT)");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, worktree_id TEXT, project_path TEXT, archived INTEGER, session_key TEXT)");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT)");
  db.run("CREATE TABLE task_attempts (id TEXT, task_id TEXT, worktree_id TEXT, state TEXT, created_at TEXT)");
  db.run("CREATE TABLE subagents (id TEXT, cwd TEXT, state TEXT, session_key TEXT, ended_at TEXT)");
  db.run("CREATE TABLE retirements (kind TEXT, ref_id TEXT, reason TEXT)");
  db.run("CREATE TABLE messages (session_key TEXT, timestamp TEXT)");
  db.run("INSERT INTO worktrees VALUES ('wt-1', ?, 'topics/own', 'branch', NULL)", [wt]);
});
afterEach(() => {
  db.close();
  if (savedRoot === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = savedRoot;
  rmSync(root, { recursive: true, force: true });
});

const gate = (over: Partial<Parameters<typeof createCleanupGate>[0]> = {}) =>
  createCleanupGate({ road: "gc", mode: () => "saved", db, readProcesses: async () => [], trash: fakeTrash, ...over });
const own = (rel: string): void => { mkdirSync(dirname(join(wt, rel)), { recursive: true }); writeFileSync(join(wt, rel), "only here"); };
const ask = (over: Parameters<typeof gate>[0] = {}) => gate(over).unsaved({ path: wt, repo, branch: "topics/own" });
/** Real git, except for the commands `wrong` picks, which fail. */
const failing = (wrong: (args: string[]) => boolean): GitRunner => async (cwd, args, opts) =>
  wrong(args) ? { code: 128, stdout: "", stderr: "no" } : defaultRunGit(cwd, args, opts);

describe("saved in full", () => {
  test("every commit on the remote, nothing of its own, nobody inside: it may go", async () => {
    expect(await ask()).toBeNull();
  });

  // The remote deletes the branch after a squash merge and still holds its tip under the pull request's ref.
  test("a deleted branch whose tip the remote keeps in refs/pull/7/head: it may go", async () => {
    const origin = join(root, "origin.git");
    expect(git(origin, "update-ref", "refs/pull/7/head", "refs/heads/topics/own").code).toBe(0);
    expect(git(origin, "update-ref", "-d", "refs/heads/topics/own").code).toBe(0);
    expect(await ask()).toBeNull();
  });

  test("a commit made after the pull request's tip is still only here: it stays", async () => {
    expect(git(join(root, "origin.git"), "update-ref", "refs/pull/7/head", "refs/heads/topics/own").code).toBe(0);
    commit(wt, "local");
    expect(await ask()).toContain("commit non pubblicati: 1");
  });

  test("installed dependencies do not hold it, at any depth", async () => {
    own("node_modules/.bin/acorn");
    own("client/node_modules/pkg/index.js");
    expect(await ask()).toBeNull();
  });

  const KEEPS: [string, string, () => void | Parameters<typeof gate>[0]][] = [
    ["a changed file", "file non salvati: a.txt", () => writeFileSync(join(wt, "a.txt"), "changed\n")],
    ["a file git never saw", "file non salvati: new.txt", () => writeFileSync(join(wt, "new.txt"), "x")],
    ["an ignored file only it has", "file ignorato suo: .env", () => writeFileSync(join(wt, ".env"), "K=1")],
    ["a video only it has, in an ignored folder with a build name", "file ignorato suo: out/", () => own("out/video-finale.mp4")],
    ["a document only it has, in build/", "file ignorato suo: build/", () => own("build/appunti.docx")],
    ["a log only it has", "file ignorato suo: misure.log", () => own("misure.log")],
    ["a link of the main checkout that points into it", "collegamento", () => { symlinkSync(join(wt, "a.txt"), join(repo, "from-main")); }],
    ["a commit on its local branch only", "commit non pubblicati: 1", () => { commit(wt, "local"); }],
    ["a commit on another local branch only", "commit non pubblicati: 1", () => { git(wt, "switch", "-q", "-c", "other"); commit(wt, "local"); }],
    ["its own branch ahead of the remote while the folder sits on main's commit", "commit non pubblicati: 1", () => { commit(wt, "local"); git(wt, "switch", "-q", "--detach", "main"); }],
    ["a branch the remote has deleted, still named by refs/remotes", "commit non pubblicati: 1", () => { git(join(root, "origin.git"), "update-ref", "-d", "refs/heads/topics/own"); }],
    ["a repository with no remote", "commit non pubblicati: 2", () => { git(repo, "remote", "remove", "origin"); }],
    ["a remote that does not answer", "remoto illeggibile: origin", () => { git(repo, "remote", "set-url", "origin", join(root, "nowhere.git")); }],
    ["a process inside", "processo nella cartella: vim", () => ({ readProcesses: async () => [{ command: "vim", cwd: join(wt, "sub") }] })],
    ["processes nobody can read", "processi non leggibili: lsof", () => ({ readProcesses: async () => ({ unread: "lsof" }) })],
    ["a running agent", "agente in corso", () => { db.run("INSERT INTO subagents VALUES ('s', ?, 'running', 'k', NULL)", [wt]); }],
    ["an agent that can still be resumed", "agente in corso o riprendibile", () => { db.run("INSERT INTO subagents VALUES ('s', ?, 'retired', 'k', ?)", [join(wt, "sub"), new Date(Date.now() - 23 * HOUR).toISOString()]); }],
    ["an open chat", "chat non archiviata", () => { db.run("INSERT INTO topics VALUES ('t', 'wt-1', NULL, 0, 'k')"); }],
    ["a chat that does not say whether it is archived", "chat non archiviata", () => { db.run("INSERT INTO topics VALUES ('t', 'wt-1', NULL, NULL, 'k')"); }],
    ["an open card on the second chat of the folder", "card non chiusa: review", () => {
      db.run("INSERT INTO topics VALUES ('t1', 'wt-1', NULL, 1, 'k1'), ('t2', 'wt-1', NULL, 1, 'k2')");
      db.run("INSERT INTO tasks VALUES ('c1', 'done', 0, 't1', NULL), ('c2', 'review', 0, 't2', NULL)");
    }],
    ["an open card that delivers its branch", "card non chiusa: todo", () => { db.run("INSERT INTO tasks VALUES ('c', 'todo', 0, NULL, 'topics/own')"); }],
    ["an open card whose attempt used it", "card non chiusa: backlog", () => {
      db.run("INSERT INTO tasks VALUES ('c', 'backlog', 0, NULL, NULL)");
      db.run("INSERT INTO task_attempts VALUES ('a', 'c', 'wt-1', 'running', NULL)");
    }],
    ["somebody else's lock", "lucchetto di un altro", () => { git(repo, "worktree", "lock", "--reason", "mine", wt); }],
    ["a submodule", "sottomodulo", () => {
      git(root, "init", "-q", "-b", "main", "sub");
      commit(join(root, "sub"), "sub");
      expect(git(wt, "submodule", "add", "-q", join(root, "sub"), "sub").code).toBe(0);
      commit(wt, "with submodule");
      git(wt, "push", "-q", "origin", "topics/own");
    }],
    ["a registry that cannot be read", "registro illeggibile", () => ({ db: null })],
    ["a registry without its tables", "lettura fallita", () => { db.run("DROP TABLE subagents"); }],
    ["a git status that fails", "git non risponde", () => ({ git: failing((a) => a.includes("status")) })],
    ["a history that cannot be read", "storia illeggibile", () => ({ git: failing((a) => a[0] === "rev-list") })],
    ["a folder git does not know", "non registrata", () => { rmSync(join(repo, ".git", "worktrees"), { recursive: true }); }],
  ];
  for (const [name, reason, prepare] of KEEPS) {
    test(`${name}: it stays`, async () => {
      const over = prepare() ?? {};
      expect(await ask(over)).toContain(reason);
    });
  }

  test.skipIf(process.platform === "win32")("a process that works elsewhere with a file of the folder open: it stays", async () => {
    const p = Bun.spawn(["sleep", "30"], { cwd: "/", stdin: Bun.file(join(wt, "a.txt")) });
    try { expect(await ask({ readProcesses: undefined })).toContain("processo nella cartella: sleep"); } finally { p.kill(); }
  });

  test("a closed card, an archived chat, an agent ended two days ago and Topics' own lock do not hold it", async () => {
    db.run("INSERT INTO topics VALUES ('t', 'wt-1', ?, 1, 'k')", [wt]);
    db.run("INSERT INTO tasks VALUES ('c', 'done', 0, 't', 'topics/own')");
    db.run("INSERT INTO subagents VALUES ('s', ?, 'retired', 'k', ?)", [wt, new Date(Date.now() - 48 * HOUR).toISOString()]);
    git(repo, "worktree", "lock", "--reason", "topics:wt", wt);
    expect(await ask()).toBeNull();
  });

  test("the open chats are read from their index, and are the ones COALESCE found", async () => {
    db.run("CREATE INDEX idx_topics_archived ON topics(archived)");
    db.run("INSERT INTO topics VALUES ('open', 'wt-9', NULL, 0, 'a'), ('path', NULL, '/p', 0, 'b'), ('unsaid', 'wt-9', '/p', NULL, 'c'), ('archived', 'wt-9', '/p', 1, 'd'), ('nowhere', NULL, NULL, 0, 'e'), ('unsaid-nowhere', NULL, NULL, NULL, 'f')");
    const seen: string[] = [];
    const noting = { prepare: (sql: string) => { seen.push(sql); return db.prepare(sql); } };
    expect(await ask({ db: noting as unknown as Database })).toBeNull();
    const [sql] = seen.filter((s) => s.includes("project_path AS path FROM topics"));
    const ids = (rows: unknown[]) => (rows as Array<{ id: string }>).map((r) => JSON.stringify(r)).sort();
    const before = "SELECT id, worktree_id AS worktreeId, project_path AS path FROM topics WHERE COALESCE(archived, 0) = 0 AND (worktree_id IS NOT NULL OR project_path IS NOT NULL)";
    expect(ids(db.prepare(sql).all())).toEqual(ids(db.prepare(before).all()));
    expect(db.prepare(sql).all()).toHaveLength(3);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).filter((d) => d.includes("topics"));
    expect(plan).toEqual(["SEARCH topics USING INDEX idx_topics_archived (archived=?)", "SEARCH topics USING INDEX idx_topics_archived (archived=?)"]);
  });

  test("the mode is read again at every question, and only `remove` skips the rule", async () => {
    commit(wt, "local");
    let mode: WorktreeGcMode = "list";
    const g = gate({ mode: () => mode });
    const f = { path: wt, repo, branch: "topics/own" };
    expect(await g.unsaved(f)).toBe("solo elenco");
    mode = "saved";
    expect(await g.unsaved(f)).toContain("non pubblicati");
    mode = "remove";
    expect(await g.unsaved(f)).toBeNull();
  });
});

describe("ignored files the scripts write again", () => {
  const HASH = "0123456789abcdef";
  const BIN = "desktop-tauri/src-tauri/binaries";
  beforeEach(() => {
    writeFileSync(join(repo, ".git", "info", "exclude"), ".cache/checks/\ndesign-conformity.json\ndesktop-tauri/src-tauri/binaries/\nopenspec/coverage-map.json\n");
    for (const f of [".cache/checks/server.tsbuildinfo", `.cache/checks/eslint-client-${HASH}.cache`, `${BIN}/pty-bridge-aarch64-apple-darwin`, "design-conformity.json", "openspec/coverage-map.json"]) own(f);
    // The sidecars also have to match the main checkout (WORKTREE-19).
    mkdirSync(join(repo, BIN), { recursive: true });
    writeFileSync(join(repo, BIN, "pty-bridge-aarch64-apple-darwin"), "only here");
  });

  test("only known outputs: it may go", async () => { expect(await ask()).toBeNull(); });

  test("a byte copy of the main checkout's file does not hold it, a different one does", async () => {
    own("out/report.html");
    mkdirSync(join(repo, "out"));
    writeFileSync(join(repo, "out/report.html"), "only here");
    expect(await ask()).toBeNull();
    writeFileSync(join(repo, "out/report.html"), "only herE");
    expect(await ask()).toContain("file ignorato suo: out/");
  });

  const STAYS: [string, string, () => void][] = [
    ["a video among them", ".cache/checks/", () => own(".cache/checks/final.mp4")],
    ["a .env among them", ".cache/checks/", () => own(".cache/checks/.env")],
    ["a name with one more suffix", ".cache/checks/", () => own(`.cache/checks/eslint-client-${HASH}.cache.bak`)],
    ["a hash one digit short", ".cache/checks/", () => own(`.cache/checks/eslint-client-${HASH.slice(1)}.cache`)],
    ["a known name one folder deeper", ".cache/checks/", () => own(".cache/checks/old/server.tsbuildinfo")],
    ["an unknown binary", `${BIN}/`, () => own(`${BIN}/my-tool-aarch64-apple-darwin`)],
    ["a link with a known name", ".cache/checks/", () => symlinkSync(join(repo, "a.txt"), join(wt, ".cache/checks/relay.tsbuildinfo"))],
    ["a link in place of a known file", "design-conformity.json", () => { rmSync(join(wt, "design-conformity.json")); symlinkSync(join(repo, "a.txt"), join(wt, "design-conformity.json")); }],
  ];
  for (const [name, held, prepare] of STAYS) {
    test(`${name}: it stays`, async () => { prepare(); expect(await ask()).toContain(`file ignorato suo: ${held}`); });
  }

  test("a precious name stays even when the main checkout has the same bytes", async () => {
    own(".env");
    writeFileSync(join(repo, ".env"), "only here");
    expect(await ask()).toContain("file ignorato suo: .env");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder nobody can read: it stays", async () => {
    own(".cache/checks/sub/x");
    chmodSync(join(wt, ".cache/checks/sub"), 0);
    try { expect(await ask()).not.toBeNull(); } finally { chmodSync(join(wt, ".cache/checks/sub"), 0o755); }
  });
});

describe("the timed roads in saved mode", () => {
  const readReport = (road: CleanupRoad) => JSON.parse(readFileSync(join(reports, `cleanup-last-${road}.json`), "utf8"));
  /** A commit only the reflog reaches: published or not is not asked of it, it goes under a ref as in every mode. */
  function reflogOnly(): string {
    const lone = commit(wt, "only the reflog");
    git(wt, "reset", "-q", "--hard", "HEAD~1");
    return lone;
  }

  function runner(over: Partial<WorktreeGcDeps> = {}) {
    const rows = new Map([["wt-1", {
      id: "wt-1", projectId: "p", absPath: wt, branchName: "topics/own", mode: "branch", name: "wt", status: "ready", baseRef: "main",
      isPushed: false, branchRenamed: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", errorMessage: null,
    } as unknown as Worktree]]);
    const store = { get: (id: string) => rows.get(id) ?? null, delete: (id: string) => rows.delete(id), list: () => [...rows.values()], listNamesForProject: () => new Set<string>() } as unknown as WorktreeStore;
    const projectStore = { get: () => ({ path: repo, id: "p", name: "proj", slug: "proj" }) } as unknown as ProjectStore;
    return createWorktreeGcRunner({
      db, worktreeStore: store as unknown as WorktreeGcDeps["worktreeStore"], projectStore: { get: () => ({ path: repo }) },
      worktreeManager: createWorktreeManager({ broadcastToAll: () => {} } as unknown as AppContext, { projectStore, worktreeStore: store }, {}),
      getTopicBySessionKey: () => null, resolveTopicCwd: () => null, svc: { get: () => null }, broadcast: () => {}, isInFlight: () => false,
      worktreeOfTask: () => null, deliveryIsOnMain: async () => null, previewList: () => [], previewTeardown: async () => {},
      readProcesses: async () => [], liveCwds: () => [], reportDir: reports, trash: fakeTrash,
      settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50, savedOnly: true }),
      ...over,
    });
  }
  const sessionEnd = (readProcesses = async (): Promise<{ command: string; cwd: string }[]> => [], over: Parameters<typeof gate>[0] = {}) => {
    db.run("INSERT INTO subagents VALUES ('s', ?, 'stopped', 'k', ?)", [wt, new Date(Date.now() - 48 * HOUR).toISOString()]);
    const g = gate({ road: "session-end", reportDir: reports, readProcesses, ...over });
    return runSessionReapRound({ db, listOnly: g.listOnly, gate: g, roots: [join(root, "worktrees")], probeOpenPaths: () => [], stopInside: async () => { stopped++; }, env: {}, switchDir: join(root, "switch") });
  };
  let stopped = 0;
  beforeEach(() => { stopped = 0; });

  const ROADS: [CleanupRoad, () => Promise<unknown>][] = [["gc", () => runner().runWorktreeGc()], ["session-end", () => sessionEnd()]];
  for (const [road, run] of ROADS) {
    test(`${road}: a saved folder goes, its branch stays, and the report is enough to put it back`, async () => {
      const lone = reflogOnly();
      const head = git(wt, "rev-parse", "HEAD").out;
      await run();
      expect(existsSync(wt)).toBe(false);
      expect(git(repo, "rev-parse", "topics/own").out).toBe(head);
      const report = readReport(road);
      expect(report).toMatchObject({ mode: "saved", removed: [{ path: wt, repo, branch: "topics/own", head }] });
      expect(report.freeBytesBefore).toBeGreaterThan(0);
      expect(report.freeBytesAfter).toBeGreaterThan(0);
      expect(report.removed[0].archiveRefs.some((r: { ref: string }) => git(repo, "merge-base", "--is-ancestor", lone, r.ref).code === 0)).toBe(true);
      expect(JSON.parse(readFileSync(join(reports, "removals.jsonl"), "utf8").trim().split("\n")[0]!)).toMatchObject({ path: wt, head, road });
      expect(Bun.spawnSync(["sh", "-c", report.removed[0].restore], { env: gitEnv() }).exitCode).toBe(0);
      expect(git(wt, "rev-parse", "HEAD").out).toBe(head);
    });

    test(`${road}: a commit on the local branch only keeps the folder whole, and the report says why`, async () => {
      commit(wt, "local");
      mkdirSync(join(wt, "node_modules"));
      writeFileSync(join(wt, "node_modules", "x"), "x");
      const refs = git(repo, "for-each-ref").out;
      await run();
      expect(existsSync(join(wt, "node_modules", "x"))).toBe(true);
      expect(git(repo, "for-each-ref").out).toBe(refs);
      expect(stopped).toBe(0);
      const report = readReport(road);
      expect(report.removed).toEqual([]);
      expect(Object.values(report.kept.reasons as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(1);
      expect(existsSync(join(reports, "removals.jsonl"))).toBe(false);
    });
  }

  // The folder is judged saved, then something is written in it while the LAST question is being answered.
  for (const [road, rel] of [["gc", "relazione.md"], ["gc", "misure.log"], ["session-end", "relazione.md"], ["session-end", "out/video-finale.mp4"]] as const) {
    test(`${road}: ${rel} written during the last read of the processes keeps the folder`, async () => {
      let reads = 0;
      let writeAt = Infinity;
      const readProcesses = async () => { if (++reads === writeAt) own(rel); return []; };
      const run = async () => { reads = 0; await (road === "gc" ? runner({ readProcesses }).runWorktreeGc() : sessionEnd(readProcesses)); };
      await run();
      expect(existsSync(wt)).toBe(false);
      writeAt = reads;
      expect(git(repo, "worktree", "add", "-q", wt, "topics/own").code).toBe(0);
      db.run("INSERT OR REPLACE INTO worktrees VALUES ('wt-1', ?, 'topics/own', 'branch', NULL)", [wt]);
      await run();
      expect(reads).toBe(writeAt);
      expect(readFileSync(join(wt, rel), "utf8")).toBe("only here");
      expect(JSON.stringify(readReport(road).kept)).toContain(rel.split("/")[0]!);
    });
  }

  test("gc: the plan gives the same answer as the pass and leaves no trace", async () => {
    const plan = async () => (await runner().planWorktreeGc())!.entries[0]!.planned;
    expect((await plan())!.action).not.toBe("keep");
    commit(wt, "local");
    expect(await plan()).toMatchObject({ action: "keep", reason: expect.stringContaining("non pubblicati") });
    expect(existsSync(reports)).toBe(false);
  });

  test("gc: the row of a folder that is missing stays, and git still remembers it", async () => {
    rmSync(wt, { recursive: true });
    const gc = runner();
    expect((await gc.runWorktreeGc())!.keptReasons).toHaveProperty("cartella assente: la riga resta");
    expect(git(repo, "worktree", "list").out).toContain(wt);
  });

  test("session end: a process inside keeps the folder and is not stopped", async () => {
    db.run("INSERT INTO subagents VALUES ('s', ?, 'stopped', 'k', ?)", [wt, new Date(Date.now() - 48 * HOUR).toISOString()]);
    const g = gate({ readProcesses: async () => [{ command: "node", cwd: wt }] });
    await runSessionReapRound({ db, listOnly: g.listOnly, gate: g, roots: [join(root, "worktrees")], probeOpenPaths: () => [], stopInside: async () => { stopped++; }, env: {}, switchDir: join(root, "switch") });
    expect([existsSync(wt), stopped]).toEqual([true, 0]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a trace that cannot be written keeps the folder", async () => {
    mkdirSync(reports);
    chmodSync(reports, 0o500);
    try { expect(await ask({ reportDir: reports })).toContain("rapporto non scrivibile"); } finally { chmodSync(reports, 0o700); }
  });

  test("the whole folder is in the Trash, counted there and not as freed", async () => {
    const bin = join(root, "Trash");
    await runner({ trash: async (path) => moveToTrashDir(path, bin, false) }).runWorktreeGc();
    expect(existsSync(wt)).toBe(false);
    expect(readFileSync(join(bin, "wt", "a.txt"), "utf8")).toBe("a\n");
    const report = readReport("gc");
    expect(report).toMatchObject({ trash: "used", removed: [{ path: wt, to: "trash" }] });
    expect(report.inTrashBytes).toBeGreaterThan(0);
    expect([hasTrash("darwin", {}), hasTrash("linux", { HOME: root, DISPLAY: ":0" }, () => false), hasTrash("linux", { HOME: root }, () => false), hasTrash("win32", { HOME: root }, () => true)]).toEqual([true, true, false, false]);
  });

  const REFUSES = async () => ({ ok: false, error: "disk" });
  for (const savedOnly of [true, false]) {
    const mode = savedOnly ? "saved" : "remove";
    const settings = () => ({ abandonDays: 7, gcForeign: "off" as const, maxPerProject: 50, savedOnly });
    const BOTH: [CleanupRoad, (trash: WorktreeGcDeps["trash"]) => Promise<unknown>][] = [
      ["gc", (trash) => runner({ trash, settings }).runWorktreeGc()],
      ["session-end", (trash) => sessionEnd(undefined, { trash, mode: () => mode })],
    ];
    for (const [road, run] of BOTH) {
      test(`${road}, ${mode}: where there is no Trash the folder stays, nobody inside is stopped, no ref is written`, async () => {
        reflogOnly();
        const refs = git(repo, "for-each-ref").out;
        await run(undefined);
        expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("a\n");
        expect([git(repo, "for-each-ref").out, stopped]).toEqual([refs, 0]);
        const report = readReport(road);
        expect(report).toMatchObject({ trash: "absent", inTrashBytes: 0, removed: [] });
        expect(JSON.stringify(report.kept)).toContain("nessun Cestino");
      });

      test(`${road}, ${mode}: a Trash that refuses keeps the folder, under the same lock with the same reason`, async () => {
        expect(git(repo, "worktree", "lock", "--reason", "topics:a name of its own", wt).code).toBe(0);
        await run(REFUSES);
        expect(existsSync(join(wt, "a.txt"))).toBe(true);
        expect(JSON.stringify(readReport(road).kept)).toContain("Cestino: disk");
        expect(readLockOffDisk(wt)).toMatchObject({ locked: true, lockReason: "topics:a name of its own" });
      });
    }
  }

  describe("the first round", () => {
    const notices: { title: string; body: string }[] = [];
    const at = (ms: number) => { now = Date.now() + ms; };
    let now = 0;
    const started = (trash: WorktreeGcDeps["trash"] = fakeTrash, notify = (n: { title: string; body: string }): boolean => { notices.push(n); return true; }) => {
      const held = () => cleanupMode(reports, "saved", {}, now);
      return runner({
        trash,
        settings: () => { const m = held(); return { abandonDays: 7, gcForeign: "off", maxPerProject: 50, listOnly: m.mode === "list", savedOnly: true, held: m.held, firstRound: m.firstRound }; },
        announce: (paths) => announceCleanup(paths, { dir: reports, language: null, trash: "system", now: () => now, notify, weigh: async () => new Map([[wt, 2e9]]) }),
      });
    };
    beforeEach(() => { notices.length = 0; at(0); });

    test("tells once and removes nothing for 24 hours, restarts included; then it goes with no click", async () => {
      await started().runWorktreeGc();
      expect(existsSync(wt)).toBe(true);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body).toMatch(/almeno 24 ore.*1 cartella va nel Cestino \(fino a 2,0 GB.*worktreeGcMode su list.*disabled/);
      expect(readReport("gc").held).toContain("primo giro");
      // Every call is a server that has just started: only the file on disk carries the time.
      for (const wait of [30 * 60_000, 12 * HOUR, 24 * HOUR - 60_000]) {
        at(wait);
        await started().runWorktreeGc();
        expect([existsSync(wt), notices.length], `${wait} ms`).toEqual([true, 1]);
      }
      at(24 * HOUR + 60_000);
      await started().runWorktreeGc();
      expect([existsSync(wt), notices.length]).toEqual([false, 1]);
    });

    test("a clock set back only makes it wait longer", async () => {
      await started().runWorktreeGc();
      for (const back of [-48 * HOUR, -24 * HOUR, 0]) {
        at(back);
        expect(cleanupMode(reports, "saved", {}, now)).toMatchObject({ mode: "list", firstRound: false });
      }
    });

    test("a notice that was not written, silently or with an error, does not start the count", async () => {
      await started(fakeTrash, () => false).runWorktreeGc();
      await started(fakeTrash, () => { throw new Error("db"); }).runWorktreeGc();
      at(48 * HOUR);
      expect(cleanupMode(reports, "saved", {}, now)).toMatchObject({ mode: "list", firstRound: true });
      await started().runWorktreeGc();
      expect([existsSync(wt), notices.length]).toEqual([true, 1]);
    });

    test("where the system has no Trash the notice names Topics' own, and says that it deletes for good and when", async () => {
      for (const [language, words] of [["it", /cestino di Topics.*dopo 7 giorni le elimina davvero.*mai prima di 24 ore/], ["en", /Topics' own Trash.*for good after 7 days.*never before 24 hours/]] as const) {
        notices.length = 0;
        expect(await announceCleanup([wt], { dir: reports, language, trash: "topics", notify: (n) => { notices.push(n); return true; }, weigh: async () => new Map([[wt, 2e9]]) })).toBe(true);
        expect(notices[0]!.body).toMatch(words);
        expect(notices[0]!.body).not.toMatch(/non svuota mai|never empties/);
      }
    });
  });

  test("a list wins wherever it is written, and the switch-off file stops the GC too", async () => {
    mkdirSync(reports);
    writeFileSync(join(reports, "announced.json"), JSON.stringify({ at: new Date(0).toISOString() }));
    const mode = () => cleanupMode(reports, "remove", {}).mode;
    expect(mode()).toBe("remove");
    recordServerEnvMode(reports, { TOPICS_WORKTREE_GC_MODE: " LIST " });
    expect(mode()).toBe("list");
    recordServerEnvMode(reports, {});
    expect(mode()).toBe("remove");
    writeFileSync(join(reports, "disabled"), "");
    expect(mode()).toBe("list");
    const gc = runner({ settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50, listOnly: mode() === "list" }) });
    await gc.runWorktreeGc();
    expect(existsSync(wt)).toBe(true);
    // Stored under an environment that says list, a `remove` would wake up later: it is a loosening all the same.
    expect(worktreeGcModeLoosens({ worktreeGcMode: "list" }, { worktreeGcMode: "remove" }, { TOPICS_WORKTREE_GC_MODE: "list" })).toBe(true);
  });

  test("the manager never deletes a file written after its own check, whoever asks for the removal", async () => {
    // Git's hook point: the last thing the manager runs before `worktree remove` is this question.
    const rows = new Map([["wt-1", { id: "wt-1", projectId: "p", absPath: wt, branchName: "topics/own", mode: "branch", baseRef: "main" } as unknown as Worktree]]);
    const store = { get: (id: string) => rows.get(id) ?? null, delete: (id: string) => rows.delete(id), list: () => [...rows.values()], listNamesForProject: () => new Set<string>() } as unknown as WorktreeStore;
    const manager = createWorktreeManager({ broadcastToAll: () => {} } as unknown as AppContext, { projectStore: { get: () => ({ path: repo }) } as unknown as ProjectStore, worktreeStore: store }, {});
    let asked = 0;
    const last = async () => { if (++asked === 2) own("relazione.md"); return null; };
    await expect(manager.delete("wt-1", { heldNow: last })).rejects.toThrow("uncommitted");
    expect(readFileSync(join(wt, "relazione.md"), "utf8")).toBe("only here");
    rmSync(join(wt, "relazione.md"));
    // Tool leftovers do not hold it, as before.
    own("graphify-out/graph.json");
    expect(await manager.delete("wt-1")).toBe(true);
    expect(existsSync(wt)).toBe(false);
  });

  test("the server hands every timed road a gate", () => {
    const boot = readServerSource();
    expect(boot).toContain("listOnly: nativeChatGate.listOnly, gate: nativeChatGate,");
    expect(boot).toContain("listOnly: sessionEndGate.listOnly, gate: sessionEndGate,");
    expect(boot).toContain("reportDir: sweepReportDir(),\n    trash: folderTrash(ctx.db),");
    expect(boot).toContain('trash: usesSystemTrash() ? "system" : "topics", notify: recordSystemNotice');
    expect(boot).toContain("announceCleanup(paths, { dir: sweepReportDir()");
    expect(boot).toContain("mode: () => cleanupMode(sweepReportDir()).mode,");
    expect(boot).toContain("recordServerEnvMode(sweepReportDir())");
  });
});

/**
 * A card closes and its folders go, asked through the doors a person uses: the task service marks it done
 * or archives it, and the runner the server boots is the one listening. No timed round anywhere.
 */
describe("a card closes", () => {
  let tasks: ReturnType<typeof svc>, cardId: string;
  const children: Array<{ kill: () => void; exited: Promise<number> }> = [];
  const savedData = process.env.APP_DATA_DIR;

  beforeEach(() => {
    process.env.APP_DATA_DIR = join(root, "data");
    writeFileSync(join(wt, "work.txt"), "work\n");
    git(wt, "add", "-A");
    commit(wt, "work");
    expect(git(wt, "push", "-q", "origin", "topics/own").code).toBe(0);
    db.close();
    db = freshDb();
    for (const column of ["worktree_id TEXT", "archived INTEGER DEFAULT 0", "session_key TEXT"]) db.run(`ALTER TABLE topics ADD COLUMN ${column}`);
    db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, abs_path TEXT, branch_name TEXT, mode TEXT, archived_checkout_ref TEXT)");
    db.run("CREATE TABLE subagents (id TEXT, cwd TEXT, state TEXT, session_key TEXT, ended_at TEXT)");
    db.run("CREATE TABLE IF NOT EXISTS retirements (kind TEXT, ref_id TEXT, reason TEXT)");
    db.run("CREATE TABLE IF NOT EXISTS messages (session_key TEXT, timestamp TEXT)");
    db.run("INSERT INTO worktrees VALUES ('wt-1', ?, 'topics/own', 'branch', NULL)", [wt]);
    db.run("INSERT INTO topics (id, worktree_id, session_key) VALUES ('chat', 'wt-1', 'k')");
    tasks = svc(db);
    cardId = tasks.create({ projectId: PID, text: "x", status: "todo", createdBy: "human" }).id;
    db.run("UPDATE tasks SET assigned_topic_id = 'chat' WHERE id = ?", [cardId]);
    db.run("INSERT INTO task_attempts (id, task_id, idx, topic_id, worktree_id, branch, state, created_at) VALUES ('a', ?, 1, 'chat', 'wt-1', 'topics/own', 'done', '2026-01-01')", [cardId]);
  });
  afterEach(async () => {
    for (const child of children.splice(0)) { child.kill(); await child.exited; }
    if (savedData === undefined) delete process.env.APP_DATA_DIR; else process.env.APP_DATA_DIR = savedData;
  });

  /** The runner as the boot builds it, with the real reading of processes, listening for closed cards. */
  function listen(over: Partial<WorktreeGcDeps> = {}, queued?: { meanwhile: () => void; answers: boolean[] }): void {
    const rows = new Map([["wt-1", {
      id: "wt-1", projectId: "p", absPath: wt, branchName: "topics/own", mode: "branch", name: "wt", status: "ready", baseRef: "main",
      isPushed: false, branchRenamed: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", errorMessage: null,
    } as unknown as Worktree]]);
    const store = { get: (id: string) => rows.get(id) ?? null, delete: (id: string) => rows.delete(id), list: () => [...rows.values()], listNamesForProject: () => new Set<string>() } as unknown as WorktreeStore;
    const projectStore = { get: () => ({ path: repo, id: "p", name: "proj", slug: "proj" }) } as unknown as ProjectStore;
    const manager = createWorktreeManager({ broadcastToAll: () => {} } as unknown as AppContext, { projectStore, worktreeStore: store }, {});
    const runner = createWorktreeGcRunner({
      db, worktreeStore: store as unknown as WorktreeGcDeps["worktreeStore"], projectStore: { get: () => ({ path: repo }) },
      // `queued`: what happens between the closer's first checks and the removal's turn in the manager's queue.
      worktreeManager: !queued ? manager : { ...manager, delete: async (id, opts) => {
        queued.meanwhile();
        const gone = await manager.delete(id, opts);
        queued.answers.push(gone);
        return gone;
      } },
      getTopicBySessionKey: () => null, resolveTopicCwd: () => null, svc: tasks, broadcast: () => {}, isInFlight: () => false,
      worktreeOfTask: () => null, deliveryIsOnMain: async () => null, previewList: () => [], previewTeardown: async () => {},
      liveCwds: () => [], reportDir: reports, trash: fakeTrash,
      settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50, savedOnly: true }),
      ...over,
    });
    onTaskClosed(db, runner.closeCard);
  }

  /** The card's evidence: one screenshot attached to the thread and one loose frame. */
  function evidence(): { dir: string; shot: string } {
    const dir = cardEvidenceDir(cardId);
    mkdirSync(dir, { recursive: true });
    const shot = join(dir, "after.png");
    writeFileSync(shot, "png");
    writeFileSync(join(dir, "frame.png"), "png");
    tasks.addComment({ taskId: cardId, author: "claude", content: "after", media: [shot] });
    return { dir, shot };
  }

  const close = (): void => { tasks.update({ taskId: cardId, actor: "human", by: "user", patch: { status: "done" } }); };
  const thread = (): string => (db.query("SELECT content FROM task_comments WHERE task_id = ?").all(cardId) as { content: string }[]).map((c) => c.content).join("\n");
  const attached = (): string => JSON.parse((db.query("SELECT media FROM task_comments WHERE task_id = ? AND media IS NOT NULL").get(cardId) as { media: string }).media)[0] as string;

  async function until(what: () => boolean): Promise<void> {
    const end = Date.now() + slackMs(60_000);
    while (!what()) {
      if (Date.now() > end) throw new Error(`not within a minute; thread: ${thread()}`);
      await Bun.sleep(100);
    }
  }

  test("done with merged work: checkout and evidence gone, the attachment still opens, the branch stays", async () => {
    expect(git(repo, "merge", "-q", "--no-ff", "--no-edit", "topics/own").code).toBe(0);
    expect(git(repo, "push", "-q", "origin", "main", ":topics/own").code).toBe(0);
    const head = git(wt, "rev-parse", "HEAD").out;
    const { dir } = evidence();
    listen();
    close();
    await until(() => !existsSync(wt) && !existsSync(dir));
    expect(git(repo, "rev-parse", "topics/own").out).toBe(head);
    // Both removals left their line in the register, the evidence folder's too.
    const logged = readFileSync(join(reports, "removals.jsonl"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { path: string }).path);
    expect(logged).toEqual([wt, dir]);
    expect(attached()).not.toContain("card-evidence");
    expect(readFileSync(attached(), "utf8")).toBe("png");
  });

  test("archived with its work on the remote: the same", async () => {
    const { dir } = evidence();
    listen();
    tasks.archive({ taskId: cardId, projectId: PID });
    await until(() => !existsSync(wt) && !existsSync(dir));
    expect(readFileSync(attached(), "utf8")).toBe("png");
  });

  test("reopened afterwards: the checkout is born again from the branch", async () => {
    listen();
    close();
    // This test makes the folder by hand, outside the manager's queue: it waits for git too.
    await until(() => !existsSync(wt) && !git(repo, "worktree", "list", "--porcelain").out.includes("refs/heads/topics/own"));
    tasks.update({ taskId: cardId, actor: "human", by: "user", patch: { status: "todo" } });
    const again = join(root, "worktrees", "proj", "again");
    const carried = await resolveCarriedWorktree({
      taskId: cardId, projectStoreId: "p",
      attempts: { list: () => [{ idx: 1, state: "done", worktreeId: "wt-1", branch: "topics/own" }] } as never,
      createWorktree: async () => { throw new Error("restarted from main"); },
      resumeProbe: ({ branch, baseBranch }) => probeResumeGit({ repoPath: repo, worktreePath: null, branch, baseBranch, recordedBase: null }),
      reviveWorktree: (projectStoreId, branch, opts) => reviveAgentWorktree({
        projectPath: () => repo,
        create: async ({ resumeBranch }) => { expect(git(repo, "worktree", "add", "-q", again, resumeBranch!).code).toBe(0); return { id: "wt-2", absPath: again }; },
        awaitMaterialisation: async (id) => ({ id, status: "ready" }),
      }, projectStoreId, branch, 1_000, opts),
    });
    expect(carried).toMatchObject({ revived: true, carriedBranch: "topics/own" });
    expect(readFileSync(join(again, "work.txt"), "utf8")).toContain("work");
  });

  const KEEPS_CLOSED: [string, string, () => void][] = [
    ["an unsaved file", "file non salvati", () => writeFileSync(join(wt, "new.txt"), "x")],
    ["a live process", "processo", () => {
      children.push(Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 120000)"], { cwd: wt, stdout: "ignore", stderr: "ignore" }));
    }],
    ["a registered checkout inside", "copia registrata", () => { expect(git(repo, "worktree", "add", "-q", "-b", "inner", join(wt, "inner"), "main").code).toBe(0); }],
    ["work merged on the local main and never published", "commit non pubblicati", () => {
      commit(wt, "local");
      expect(git(repo, "merge", "-q", "--no-ff", "--no-edit", "topics/own").code).toBe(0);
    }],
  ];
  for (const [name, reason, prepare] of KEEPS_CLOSED) {
    test(`${name}: intact, and the card says why`, async () => {
      const { dir, shot } = evidence();
      prepare();
      listen({ closeDelaysMs: [200] });
      close();
      await until(() => thread().includes("Pulizia alla chiusura"));
      expect(thread()).toContain(reason);
      expect(readFileSync(join(wt, "work.txt"), "utf8")).toContain("work");
      expect(existsSync(shot)).toBe(true);
      expect(existsSync(dir)).toBe(true);
    });
  }

  let busy = false;
  const TAKEN_BACK: [string, () => void][] = [
    ["the card is reopened", () => { tasks.update({ taskId: cardId, actor: "human", by: "user", patch: { status: "todo" } }); }],
    ["a turn starts", () => { busy = true; }],
    ["a commit is made", () => { commit(wt, "late"); }],
  ];
  for (const [name, meanwhile] of TAKEN_BACK) {
    test(`${name} while the removal waits in the queue: the checkout stays`, async () => {
      busy = false;
      const answers: boolean[] = [];
      listen({ closeDelaysMs: [200], isInFlight: () => busy }, { meanwhile, answers });
      close();
      await until(() => answers.length > 0);
      expect(answers).toEqual([false]);
      expect(readFileSync(join(wt, "work.txt"), "utf8")).toContain("work");
    });
  }

  /** A card that worked in no checkout of its own: only the evidence folder is left to judge. */
  const noCheckout = (): void => {
    db.run("DELETE FROM task_attempts WHERE task_id = ?", [cardId]);
    db.run("UPDATE tasks SET assigned_topic_id = NULL WHERE id = ?", [cardId]);
  };

  test("cleanup set to list only: the evidence folder stays, and the card says why", async () => {
    noCheckout();
    const { dir, shot } = evidence();
    listen({ closeDelaysMs: [200], settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50, savedOnly: true, listOnly: true }) });
    close();
    await until(() => thread().includes("Pulizia alla chiusura"));
    expect(thread()).toContain("solo elenco");
    expect(existsSync(shot)).toBe(true);
    expect(attached()).toBe(shot);
    expect(existsSync(dir)).toBe(true);
  });

  test("a registered checkout inside the evidence folder: intact, and the card says why", async () => {
    const { dir } = evidence();
    const copy = join(dir, "copy");
    expect(git(repo, "worktree", "add", "-q", "-b", "inner", copy, "main").code).toBe(0);
    writeFileSync(join(copy, "unsaved.ts"), "only here");
    listen({ closeDelaysMs: [200] });
    close();
    await until(() => thread().includes("Pulizia alla chiusura"));
    expect(thread()).toContain("copia registrata");
    expect(readFileSync(join(copy, "unsaved.ts"), "utf8")).toBe("only here");
    expect(existsSync(dir)).toBe(true);
  });
});
