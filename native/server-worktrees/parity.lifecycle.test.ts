/**
 * @covers RUSTSRV-05
 * The lifecycle of a worktree in Rust against what Bun did on the same inputs
 * (`parity.lifecycle.cases.json`), errors included. The repositories and the
 * databases are made here.
 *
 *   cargo build --release --manifest-path native/server-worktrees/Cargo.toml
 *   bun test native/server-worktrees/parity.lifecycle.test.ts
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./driver";
import { recordedCases } from "../recorded";

// Nothing here may see a real home.
const home = mkdtempSync(join(tmpdir(), "parity-life-home-"));
process.env.TOPICS_HOME = home;
process.env.TOPICS_WORKTREES_DIR = join(home, "worktrees");

const driver = startDriver();
const roots = [home];
afterAll(async () => {
  driver.stop();
  // Windows keeps a file while the driver is ending, or while a statement on it waits for the collector.
  Bun.gc(true);
  for (const root of roots) {
    for (let left = 20; ; left--) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (err) {
        if (left === 0) throw err;
        await Bun.sleep(250);
      }
    }
  }
}, 60_000);

const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const bunSaid = recordedCases(import.meta.path);
/** Holds what the driver did to what Bun did. */
/** "setup runs" prints the version of the git installed on the machine. */
const anyGit = (value: unknown) => JSON.parse(JSON.stringify(value ?? null).replace(/git version \d+(\.\d+)+[^"\\]*/g, "git version N"));
const held = (key: string, value: unknown) => expect(anyGit(value)).toEqual(anyGit(bunSaid.take(key)));

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { env: { ...process.env }, cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(dir: string, file: string, content = file) {
  writeFileSync(join(dir, file), content);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", file);
}

const SCHEMA = `CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, branch_name TEXT, base_ref TEXT,
  mode TEXT NOT NULL CHECK(mode IN ('branch', 'reuse', 'detached')), abs_path TEXT NOT NULL UNIQUE, is_pushed INTEGER NOT NULL DEFAULT 0,
  branch_renamed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', error_message TEXT, created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'topics', session_ref TEXT, archived_checkout_ref TEXT);
  CREATE UNIQUE INDEX idx_worktrees_project_name ON worktrees(project_id, name);`;

/** A repository, a database and a worktree root of their own. */
function bench() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "parity-life-")));
  roots.push(base);
  const repo = join(base, "repo");
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.name", "t");
  sh(repo, "config", "user.email", "t@localhost");
  commit(repo, "a.txt");
  const root = join(base, "worktrees");
  const file = join(base, "topics.db");
  const db = new Database(file);
  db.exec(SCHEMA);
  const projects = [{ id: "p", slug: "proj", path: repo }];
  return { base, repo, root, file, db, projects };
}
type Bench = ReturnType<typeof bench>;


const rust = (b: Bench, op: string, args: any) => driver.call("worktreeManager", { db: b.file, root: b.root, projects: b.projects, op, ...args });

/** What differs between two benches that did the same: their folder, ids, hours and commits. */
function scrub(b: Bench, value: unknown): any {
  const folder = JSON.stringify(b.base).slice(1, -1);
  return JSON.parse(
    JSON.stringify(plain(value))
      .replaceAll(folder, "BASE")
      .replaceAll(b.base.replaceAll("\\", "/"), "BASE")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, "UUID")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "TIME")
      .replace(/\d{4}-\d{2}-\d{2}T\d{6}Z/g, "STAMP")
      .replace(/\b[0-9a-f]{40}\b/g, "SHA"),
  );
}

/** Git's list of worktrees, read by the side under test. */
type Listed = Array<Record<string, unknown>>;
const listing = (b: Bench) => sh(b.repo, "worktree", "list", "--porcelain", "-z");

/** The repository, the rows and the folders after an operation. */
function state(b: Bench, listed: Listed) {
  const list = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith(".")).sort() : null);
  return {
    refs: sh(b.repo, "for-each-ref", "--format=%(refname)").split("\n"),
    listed: listed.map((w) => ({ ...w, head: null })),
    rows: b.db.query("SELECT * FROM worktrees ORDER BY name").all(),
    folders: list(join(b.root, "proj")),
    foreign: list(join(b.base, "elsewhere")),
  };
}

type Step = [op: string, args: any | ((b: Bench) => any)] | ((b: Bench) => void);
const row = (b: Bench): any => b.db.query("SELECT * FROM worktrees").get();
const create: Step = ["create", { projectId: "p", name: "work", mode: "branch", baseRef: "main" }];
const del = (options = {}): Step => ["delete", (b) => ({ id: row(b).id, options })];
const at = (b: Bench, ...rest: string[]) => join(b.root, "proj", "work", ...rest);
const foreign = (...args: string[]): Step => (b) => void sh(b.repo, "worktree", "add", "-q", ...args, join(b.base, "elsewhere"));
const relocate = (op: string, action: string, extra = {}): Step => [op, (b) => ({ action, path: join(b.base, "elsewhere"), ...extra })];
const relock = (reason: string): Step => (b) => {
  sh(b.repo, "worktree", "unlock", at(b));
  sh(b.repo, "worktree", "lock", "--reason", reason, at(b));
};
const config = (value: unknown): Step => (b) => {
  mkdirSync(join(b.repo, ".topics"));
  writeFileSync(join(b.repo, ".topics", "worktree.json"), JSON.stringify(value));
};

const LIVES: Record<string, Step[]> = {
  "born and deleted": [create, del()],
  "unknown project": [["create", { projectId: "x", mode: "branch", baseRef: "main" }]],
  "bad name": [["create", { projectId: "p", name: "Bad Name", mode: "branch", baseRef: "main" }]],
  "bad base": [["create", { projectId: "p", name: "work", mode: "branch", baseRef: "nowhere" }], del()],
  "refused by the hook": [["create", { projectId: "p", name: "work", mode: "branch", baseRef: "main", hookRefusal: "not today" }]],
  "path taken on disk": [(b) => void mkdirSync(at(b), { recursive: true }), create],
  "name taken in the database": [
    ["insert", (b) => ({ projectId: "p", name: "work", branchName: null, baseRef: null, mode: "detached", absPath: join(b.base, "x") })],
    create,
  ],
  "from inside a worktree": [create, (b) => void (b.projects[0]!.path = at(b)), ["create", { projectId: "p", name: "two", mode: "branch", baseRef: "main" }]],
  "no repository": [(b) => void (b.projects[0]!.path = b.base), create],
  reuse: [(b) => void sh(b.repo, "branch", "own"), ["create", { projectId: "p", name: "work", mode: "reuse", baseRef: "own" }], del()],
  detached: [["create", { projectId: "p", name: "work", mode: "detached", baseRef: "main" }], del()],
  "resumed branch": [(b) => void sh(b.repo, "branch", "topics/old"), ["create", { projectId: "p", name: "work", mode: "branch", baseRef: "main", resumeBranch: "topics/old" }]],
  "setup runs": [config({ setup: { command: "git", args: ["--version"] } }), create],
  "setup fails": [config({ setup: { command: "git", args: ["no-such-command"] } }), create],
  "uncommitted stays": [create, (b) => writeFileSync(at(b, "new.txt"), "x"), del()],
  "uncommitted, thrown away": [create, (b) => writeFileSync(at(b, "new.txt"), "x"), del({ discard: true })],
  "own commits": [create, (b) => commit(at(b), "b.txt"), del()],
  "own commits, thrown away": [create, (b) => commit(at(b), "b.txt"), del({ discard: true })],
  "branch asked to stay": [create, del({ deleteBranch: false })],
  "unknown base": [create, (b) => void b.db.exec("UPDATE worktrees SET base_ref = 'nowhere'"), del()],
  "foreign lock": [create, relock("somebody"), del(), del({ discard: true })],
  "claude-code lock with no marker": [create, relock("claude-code:s"), del()],
  "folder deleted by hand": [create, (b) => rmSync(at(b), { recursive: true, force: true }), del()],
  "registration lost": [create, (b) => rmSync(join(b.repo, ".git/worktrees/work"), { recursive: true, force: true }), del()],
  "registration lost and new files": [
    create,
    (b) => writeFileSync(at(b, "new.txt"), "x"),
    (b) => rmSync(join(b.repo, ".git/worktrees/work"), { recursive: true, force: true }),
    del(),
  ],
  "project gone": [create, (b) => void (b.projects = []), del()],
  "archived stays": [create, (b) => void b.db.exec("UPDATE worktrees SET archived_checkout_ref = 'refs/heads/topics/work'"), del()],
  "archived comes back": [
    create,
    (b) => void sh(b.repo, "worktree", "unlock", at(b)),
    (b) => void sh(b.repo, "worktree", "remove", at(b)),
    ["restore", (b) => ({ id: row(b).id, ref: "refs/heads/topics/work" })],
  ],
  "archived, still in place": [create, ["restore", (b) => ({ id: row(b).id, ref: "refs/heads/topics/work" })]],
  "archived, path occupied": [create, ["restore", (b) => ({ id: row(b).id, ref: "refs/heads/main" })]],
  "archived, branch lost": [create, (b) => rmSync(at(b), { recursive: true, force: true }), ["restore", (b) => ({ id: row(b).id, ref: "refs/heads/nothing" })]],
  "adopt, twice, then forget": [foreign("-b", "theirs"), relocate("run", "adopt"), relocate("check", "adopt"), relocate("run", "adopt"), del()],
  "adopt a detached one": [foreign("--detach"), relocate("run", "adopt")],
  "adopted and removed": [foreign("-b", "theirs"), relocate("run", "adopt"), relocate("run", "remove")],
  move: [foreign("-b", "theirs"), relocate("check", "move"), relocate("run", "move")],
  "remove a branch": [foreign("-b", "theirs"), relocate("check", "remove"), relocate("run", "remove")],
  "remove a detached one with commits": [foreign("--detach"), (b) => commit(join(b.base, "elsewhere"), "b.txt"), relocate("run", "remove")],
  "dirty is refused": [foreign("-b", "theirs"), (b) => writeFileSync(join(b.base, "elsewhere", "new.txt"), "x"), relocate("run", "move"), relocate("run", "remove")],
  "locked is refused": [foreign("-b", "theirs"), (b) => void sh(b.repo, "worktree", "lock", join(b.base, "elsewhere")), relocate("run", "move")],
  "live is refused": [foreign("-b", "theirs"), relocate("run", "remove", { live: true })],
  "at work is refused": [foreign("-b", "theirs"), relocate("run", "adopt"), relocate("run", "remove", { taskActive: true })],
  "missing is refused": [relocate("check", "move"), relocate("check", "quarantine"), relocate("check", "restore")],
  "main checkout is refused": [["check", (b) => ({ action: "remove", path: b.repo })]],
  "inside the root is refused": [create, ["check", (b) => ({ action: "move", path: at(b) })], ["check", (b) => ({ action: "quarantine", path: at(b) })]],
};

describe("a life of a worktree, on real repositories", () => {
  for (const [name, steps] of Object.entries(LIVES)) {
    test(name, async () => {
      const rs = bench();
      for (const [k, step] of steps.entries()) {
        if (typeof step === "function") {
          step(rs);
          continue;
        }
        const [op, args] = step;
        const of = (b: Bench) => (typeof args === "function" ? args(b) : args);
        const got = await rust(rs, op, of(rs));
        held(`${name}, step ${k}`, scrub(rs, got));
        const listed = await driver.call<Listed>("parseWorktreeList", { text: listing(rs) });
        held(`${name}, state after step ${k}`, scrub(rs, state(rs, listed)));
      }
      rs.db.close();
    }, 60_000);
  }
});

test("the rows of the store, conflicts included", async () => {
  const rs = bench();
  const input = { projectId: "p", name: "one", branchName: "b", baseRef: "main", mode: "branch", absPath: "/x/one" };
  const steps: Array<[string, (b: Bench) => any]> = [
    ["insert", () => input],
    ["insert", () => ({ ...input, name: "two" })],
    ["insert", () => ({ ...input, absPath: "/x/two" })],
    ["insert", () => ({ ...input, name: "two", absPath: "/x/two", source: "codex", sessionRef: "s" })],
    ["update", (b) => ({ id: row(b).id, patch: { name: "two" } })],
    ["update", (b) => ({ id: row(b).id, patch: { status: "error", errorMessage: "e" } })],
    ["update", (b) => ({ id: row(b).id, patch: { errorMessage: null } })],
    ["update", () => ({ id: "nobody", patch: {} })],
    ["list", () => ({ projectId: "p", status: "pending" })],
    ["list", () => ({ projectId: "q" })],
  ];
  for (const [k, [op, args]] of steps.entries()) {
    held(`store, step ${k}`, scrub(rs, await rust(rs, op, args(rs))));
  }
  rs.db.close();
});

test("markers and locks", async () => {
  const b = bench();
  const wt = join(b.base, "elsewhere");
  sh(b.repo, "worktree", "add", "-q", "-b", "theirs", wt);
  for (const [i, path] of [wt, b.repo, b.base, join(b.base, "missing", "deep")].entries()) {
    held(`canonical path ${i}`, scrub(b, await driver.call("canonicalPath", { path })));
    held(`admin folder ${i}`, scrub(b, await driver.call("worktreeAdminDir", { path })));
    held(`lock off disk ${i}`, scrub(b, await driver.call("readLockOffDisk", { path })));
  }
  const markers = [
    { worktreeId: "w", projectId: "p", createdAt: "2026-01-01T00:00:00.000Z" },
    { worktreeId: "w", projectId: "p", creator: "nobody knows", session: { id: "" }, machine: "" },
    { worktreeId: "w", projectId: "p", createdAt: 3, creator: "codex", session: { id: "s", transcript: "/t" }, machine: "m", more: 1 },
    { worktreeId: "w" },
    { worktreeId: "w", projectId: "p", creator: null, session: "s" },
    {},
  ];
  for (const [i, marker] of markers.entries()) {
    held(`owner marker ${i}`, await driver.call("parseOwnerMarker", { marker }));
  }
  const full: any = { worktreeId: "w", projectId: "p", createdAt: "2026-01-01T00:00:00.000Z", creator: "claude-code", session: { id: "s", transcript: join(b.base, "t.jsonl") } };
  expect(await driver.call("writeOwnerMarker", { path: wt, marker: full })).toBe(true);
  const markerName = bunSaid.take<string>("the name of the owner marker");
  const file = join((await driver.call<string>("worktreeAdminDir", { path: wt }))!, markerName);
  const written = readFileSync(file, "utf8");
  expect(JSON.parse(written)).toEqual(full);
  held("the owner marker as written", scrub(b, written));
  const mark = async (marker: unknown) => expect(await driver.call("writeOwnerMarker", { path: wt, marker })).toBe(true);

  const now = Date.parse("2026-06-01T00:00:00.000Z");
  let asked = 0;
  const facts = async () => {
    const got = await driver.call<any>("readClaudeCodeLockFacts", { path: wt, reason: "claude-code:s", abandonDays: 7, now });
    const rounded = (f: any) => ({ ...f, transcriptIdleMs: Math.round((f.transcriptIdleMs ?? -1) / 10) });
    const n = asked++;
    held(`lock facts ${n}`, scrub(b, rounded(got)));
    const verdict = bunSaid.take<{ lift: boolean }>(`lock verdict ${n}`);
    expect(await driver.call("claudeCodeLockVerdict", got)).toEqual(verdict);
    return verdict.lift;
  };
  expect(await facts()).toBe(false);
  writeFileSync(join(b.base, "t.jsonl"), "{}");
  utimesSync(join(b.base, "t.jsonl"), new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
  expect(await facts()).toBe(false);
  sh(b.repo, "update-ref", "refs/remotes/origin/main", "main");
  expect(await facts()).toBe(true);
  // `worktree-hook.sh` writes the date with no milliseconds.
  for (const [createdAt, lifted] of [["2026-01-01T00:00:00Z", true], ["2026-05-31T12:00:00Z", false], ["", false], ["2026-13-01T00:00:00Z", false]] as const) {
    await mark({ ...full, createdAt });
    expect(await facts()).toBe(lifted);
  }
  await mark(full);
  writeFileSync(join(wt, "new.txt"), "x");
  expect(await facts()).toBe(false);

  for (const [i, reason] of ["topics:x", "claude-code:s", "a reason\nwith two lines", ""].entries()) {
    sh(b.repo, "worktree", "lock", "--reason", reason, wt);
    held(`lock ${i}, off disk`, scrub(b, await driver.call("readLockOffDisk", { path: wt })));
    const text = sh(b.repo, "worktree", "list", "--porcelain", "-z");
    held(`lock ${i}, listed`, scrub(b, await driver.call("parseWorktreeList", { text })));
    const lifted = await driver.call("unlockOwned", { repo: b.repo, path: wt });
    held(`lock ${i}, lifted`, lifted);
    if (!lifted) sh(b.repo, "worktree", "unlock", wt);
  }

  for (const [i, path] of [wt, b.repo, b.base].entries()) {
    held(`head branch ${i}`, await driver.call("headBranch", { path }));
  }
});

test("the cap", async () => {
  const at = (id: string, projectId: string, createdAtMs: number, extra = {}) => ({ id, projectId, createdAtMs, status: "ready", inRoot: true, exempt: false, ...extra });
  const rows: any[] = [
    at("b", "p", 2), at("a", "p", 2), at("c", "p", 1), at("d", "p", 0, { exempt: true }), at("e", "p", 0, { status: "error" }),
    at("f", "p", 0, { inRoot: false }), at("g", "p", 0, { status: "pending" }), at("h", "q", 1), at("i", "q", 0), at("l", "a", 1), at("m", "a", 0),
  ];
  for (const max of [0, 1, 2, 4, 9]) held(`over a cap of ${max}`, await driver.call("planOverCap", { rows, max }));
});

test("the rules of Windows", async () => {
  for (const windows of [true, false]) {
    held(`git arguments, windows ${windows}`, await driver.call("worktreeGitArgs", { args: ["worktree", "add"], windows }));
    for (const [code, text] of [["EBUSY", ""], ["EPERM", ""], ["ENOENT", ""], [undefined, "Permission denied"], [undefined, "Access is denied."], [undefined, "not empty"]]) {
      held(`removal ${code} ${text}, windows ${windows}`, await driver.call("removalMeansAlive", { code, text, windows }));
    }
  }
});

test("what a new checkout gets from its project", async () => {
  const b = bench();
  const configs = [
    "{", "null", "[]", "{}",
    '{"setup":{"command":" ","args":[]},"run":{"command":"x","args":["a",1]},"archive":{"command":"x"}}',
    '{"setup":{"command":"x","args":["a"],"timeoutMs":"5000"},"run":{"command":"x","args":[]},"archive":{"command":"x","args":[],"timeoutMs":-1}}',
    '{"setup":{"command":"x","args":["a",1]},"archive":{"command":"x","args":[],"timeoutMs":9e9}}',
  ];
  // `run` is read by nobody on the server: Rust leaves it out.
  held("project config, no file", await driver.call("readWorktreeProjectConfig", { path: b.repo }));
  mkdirSync(join(b.repo, ".topics"));
  const file = join(b.repo, ".topics", "worktree.json");
  for (const [i, text] of configs.entries()) {
    writeFileSync(file, text);
    held(`project config ${i}`, await driver.call("readWorktreeProjectConfig", { path: b.repo }));
  }
  const lines = Array.from({ length: 30 }, (_, i) => `console.log(${i})`).join(";");
  const anyBun = (v: unknown) => scrub(b, JSON.parse(JSON.stringify(v).replaceAll(JSON.stringify(process.execPath).slice(1, -1), "BUN")));
  for (const [i, setup] of [
    { command: process.execPath, args: ["-e", `${lines};console.error("port "+process.env.TOPICS_PORT)`] },
    { command: process.execPath, args: ["-e", "process.exit(3)"] },
    { command: process.execPath, args: ["-e", "setTimeout(()=>{},20000)"], timeoutMs: 700 },
  ].entries()) {
    writeFileSync(file, JSON.stringify({ setup }));
    held(`setup command ${i}`, anyBun(await driver.call<any>("runWorktreeCommand", { project: b.repo, path: b.repo, port: 20001 })));
  }

  const known = ["/w/one", "/w/two", "/w/one", ...Array.from({ length: 400 }, (_, i) => `/w/${i}`)];
  const ports: unknown[] = [];
  for (const path of [...known, "/not/known"]) ports.push(await driver.call("worktreePort", { path, known }));
  held("the ports", ports);
}, 60_000);

test("the files of .worktreeinclude", async () => {
  const b = bench();
  let round = 0;
  const compare = async () => {
    const wanted = bunSaid.take<{ copied: string[]; skipped: string[] }>(`includes ${round++}`);
    expect(await driver.call("copyWorktreeIncludes", { project: b.repo, path: mkdtempSync(join(b.base, "rust-")) })).toEqual(wanted);
    return wanted;
  };
  expect((await compare()).copied).toEqual([]);
  writeFileSync(join(b.repo, ".env"), "secret");
  mkdirSync(join(b.repo, "deep", "er"), { recursive: true });
  writeFileSync(join(b.repo, "deep", "er", "x.local"), "x");
  writeFileSync(join(b.base, "outside.local"), "x");
  if (process.platform !== "win32") symlinkSync(join(b.base, "outside.local"), join(b.repo, "link.local"));
  writeFileSync(join(b.repo, ".worktreeinclude"), "# comment ../\r\n.env\r\n*.local\n");
  expect((await compare()).copied).toEqual([".env", "deep/er/x.local"]);
  writeFileSync(join(b.repo, ".worktreeinclude"), ".env\n../outside.local\na/../b\n");
  expect((await compare()).skipped.length).toBe(2);
});

test("the sidecars", async () => {
  const b = bench();
  const inside = (...rest: string[]) => join(b.base, ...rest);
  const crate = ["desktop-tauri", "src-tauri"];
  let round = 0;
  const step = async (name: string) => {
    const wanted = bunSaid.take<string>(`sidecars ${round++}: ${name}`);
    expect(await driver.call("provisionTauriSidecars", { project: b.repo, path: inside(`rust-${name}`) })).toBe(wanted);
    return wanted;
  };
  expect(await step("bare")).toBe("no-crate");
  for (const side of ["bun", "rust"]) mkdirSync(inside(`${side}-wt`, ...crate), { recursive: true });
  expect(await step("wt")).toBe("no-source");
  mkdirSync(join(b.repo, ...crate, "binaries"), { recursive: true });
  writeFileSync(join(b.repo, ...crate, "binaries", "tool"), "x");
  await step("wt");
  expect(readFileSync(inside("rust-wt", ...crate, "binaries", "tool"), "utf8")).toBe("x");
  expect(await step("wt")).toBe("present");
});

test("the project of an agent and its cargo folder", async () => {
  const projects: Record<string, string> = { "/a": "pa" };
  const worktrees: Record<string, string> = { "/w": "pw", "/a": "no" };
  for (const c of [{ cwd: "/a" }, { cwd: "/x", parentCwd: "/w", topicCwd: "/a" }, { cwd: "", parentCwd: null, topicCwd: "/x" }, {}, { cwd: "/x", topicCwd: "/y" }]) {
    held(`agent project ${JSON.stringify(c)}`, await driver.call("resolveAgentProject", { ...c, projects, worktrees }));
  }
  const root = join(home, "worktrees");
  for (const slug of ["topics-app", "a b/c", "..", "", "è1"]) {
    for (const mode of ["shared", "per-worktree"] as const) {
      const underHome = (v: unknown) => JSON.parse(JSON.stringify(v ?? null).replaceAll(JSON.stringify(home).slice(1, -1), "HOME"));
      held(`cargo folder ${slug} ${mode}`, underHome(await driver.call("cargoTargetDir", { shared: mode === "shared", root, slug })));
    }
  }
});

test("which folder may hold the worktrees", async () => {
  const b = bench();
  const osTmp = join(b.base, "tmp");
  const own = join(b.base, "home");
  const full = join(b.base, "full");
  const empty = join(b.base, "empty");
  for (const dir of [osTmp, own, full, empty]) mkdirSync(dir);
  writeFileSync(join(full, "x"), "x");
  const system = process.platform === "win32" ? [process.env.SystemRoot!, join(process.env.ProgramFiles!, "x"), "C:\\", "C:/wt", "\\wt"] : ["/", "/usr/x", "/home", "/home/x/wt", "/private/tmp/x", "/opt", "/opt/x"];
  const raws = ["", " ", "wt", "./wt", "~", "~/", "~/wt/", "~/a/../wt", own, join(own, "wt"), b.base, osTmp, join(osTmp, "x"), full, empty, b.repo, join(b.repo, "wt"), ...system];
  // The folders of this test sit in the temporary area: on Unix `/tmp` itself is refused anyway.
  for (const [i, raw] of raws.entries()) {
    for (const isTopicsRoot of [true, false]) {
      held(`root ${i}, ours ${isTopicsRoot}`, scrub(b, await driver.call("worktreeRoot", { raw, home: own, osTmp, projectPaths: [b.repo, ""], isTopicsRoot })));
    }
  }
});
