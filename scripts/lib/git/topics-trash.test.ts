/**
 * Topics' own Trash, for the systems that have none: a folder goes in whole but for what can be
 * rebuilt, says where it came from, comes back with one command, and is deleted for good only from
 * in there, only when Topics wrote it, after 7 days (or after one, when the disk is short).
 * Real git and real removals, all under `mkdtemp`.
 *
 * @covers WORKTREE-09
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readServerSource } from "../../../tests/helpers/server-source";
import { slackMs } from "../../../tests/helpers/time-slack";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { expireTopicsTrash, folderTrash, listTopicsTrash, moveToTopicsTrash } from "./topics-trash";

setDefaultTimeout(slackMs(60_000));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SCRIPT = resolve(import.meta.dir, "../../topics-trash.ts");

describe("Topics' own Trash", () => {
  let root: string, repo: string, wt: string, dir: string, head: string;

  function git(cwd: string, ...args: string[]): { code: number; out: string } {
    const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
    return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim() };
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "topics-trash-")));
    repo = join(root, "repo");
    wt = join(root, "worktrees", "proj", "wt");
    dir = join(root, "home", "removed-folders");
    mkdirSync(join(root, "worktrees", "proj"), { recursive: true });
    git(root, "init", "-q", "-b", "main", "repo");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\nbuild/\n");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    expect(git(repo, "worktree", "add", "-q", "-b", "topics/own", wt, "main").code).toBe(0);
    git(wt, "commit", "-q", "--allow-empty", "-m", "work");
    head = git(wt, "rev-parse", "HEAD").out;
    for (const d of ["node_modules", "build"]) mkdirSync(join(wt, d));
    writeFileSync(join(wt, "node_modules", "x.js"), "x");
    writeFileSync(join(wt, "build", "notes.docx"), "only here");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const move = (over: Partial<Parameters<typeof moveToTopicsTrash>[2]> = {}) => moveToTopicsTrash(wt, { repo, branch: "topics/own", task: "card-1" }, { dir, ...over });
  /** What the callers do next: git forgets the folder that is no longer there. */
  const forget = () => expect(git(repo, "worktree", "remove", wt).code).toBe(0);
  const expire = (now: number, freeGb = 100) => expireTopicsTrash({ dir, now, floorGb: 12, freeGb: () => freeGb });
  /** An entry as Topics leaves it, put in `ago` ms before `now`. */
  async function entry(name: string, now: number, ago: number): Promise<void> {
    const from = join(root, "worktrees", "proj", name);
    mkdirSync(from);
    writeFileSync(join(from, "f.txt"), name);
    expect((await moveToTopicsTrash(from, {}, { dir, now: () => now - ago })).ok).toBe(true);
  }
  const left = () => listTopicsTrash(dir).map((e) => e.name).sort();

  test("the folder goes in with the ignored file only it had, without what can be rebuilt, and says where it came from", async () => {
    const at = Date.parse("2026-12-24T10:00:00Z");
    const r = await move({ now: () => at });
    expect(r).toMatchObject({ ok: true, via: "topics" });
    expect(existsSync(wt)).toBe(false);
    const [e] = listTopicsTrash(dir);
    expect(e).toMatchObject({ from: wt, name: "wt", repo, branch: "topics/own", head, task: "card-1", at: "2026-12-24T10:00:00.000Z" });
    expect(readFileSync(join(e!.folder, "build", "notes.docx"), "utf8")).toBe("only here");
    expect(existsSync(join(e!.folder, "node_modules"))).toBe(false);
    expect(e!.bytes).toBe(r.bytes!);
  });

  test("another disk: the folder stays whole, nothing is copied", async () => {
    const r = await move({ deviceOf: (p) => (p === wt ? 1 : 2) });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("altro disco") });
    expect(existsSync(join(wt, "node_modules", "x.js"))).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(git(repo, "for-each-ref", "refs/topics").out).toBe("");
  });

  test("a rename that fails leaves the folder where it was, and no entry or ref behind", async () => {
    const r = await move({ rename: () => { throw new Error("EBUSY"); } });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("EBUSY") });
    expect(existsSync(join(wt, "build", "notes.docx"))).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(git(repo, "for-each-ref", "refs/topics").out).toBe("");
  });

  test("7 days and not before; a clock set back only makes it wait", async () => {
    const now = Date.now();
    await entry("old", now, 7 * DAY + 60_000);
    await entry("young", now, 7 * DAY - 60_000);
    await entry("ahead", now, -30 * DAY);
    expect(await expire(now - 60 * DAY)).toBe(0);
    expect(await expire(now)).toBe(1);
    expect(left()).toEqual(["ahead", "young"]);
  });

  test("a short disk: the oldest go first, only until there is room, and never before 24 hours", async () => {
    const now = Date.now();
    for (const [name, ago] of [["c", 2 * DAY], ["a", 5 * DAY], ["b", 3 * DAY], ["fresh", DAY - 60_000]] as const) await entry(name, now, ago);
    let free = 10;
    expect(await expireTopicsTrash({ dir, now, floorGb: 12, freeGb: () => free++ })).toBe(2);
    expect(left()).toEqual(["c", "fresh"]);
    expect(await expire(now, 1)).toBe(1);
    expect(left()).toEqual(["fresh"]);
    // A disk nobody could measure is not a short one.
    expect(await expireTopicsTrash({ dir, now: now + 2 * DAY, floorGb: 12, freeGb: () => null })).toBe(0);
  });

  test("only what Topics put there goes: no link is followed, no path outside is touched", async () => {
    const now = Date.now();
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "mine");
    await entry("with-link", now, 8 * DAY);
    const [e] = listTopicsTrash(dir);
    symlinkSync(outside, join(e!.folder, "link"));
    const card = JSON.parse(readFileSync(join(dir, e!.id, "entry.json"), "utf8"));
    // An entry whose card names another one, one with no card, links in place of an entry or its folder, somebody's folder.
    mkdirSync(join(dir, "1700000000000-aaaaaa", "folder"), { recursive: true });
    writeFileSync(join(dir, "1700000000000-aaaaaa", "entry.json"), JSON.stringify(card));
    mkdirSync(join(dir, "1700000000000-bbbbbb", "folder"), { recursive: true });
    // The link leads to what looks like an entry in every way: only its being a link says no.
    mkdirSync(join(outside, "folder"));
    writeFileSync(join(outside, "folder", "f.txt"), "mine");
    writeFileSync(join(outside, "entry.json"), JSON.stringify({ ...card, id: "1700000000000-cccccc" }));
    symlinkSync(outside, join(dir, "1700000000000-cccccc"));
    mkdirSync(join(dir, "1700000000000-dddddd"));
    writeFileSync(join(dir, "1700000000000-dddddd", "entry.json"), JSON.stringify({ ...card, id: "1700000000000-dddddd" }));
    symlinkSync(outside, join(dir, "1700000000000-dddddd", "folder"));
    mkdirSync(join(dir, "mine", "folder"), { recursive: true });
    writeFileSync(join(dir, "mine", "entry.json"), JSON.stringify({ ...card, id: "mine" }));
    expect(await expire(now)).toBe(1);
    expect(readdirSync(outside).sort()).toEqual(["entry.json", "folder", "keep.txt"]);
    expect(readFileSync(join(outside, "folder", "f.txt"), "utf8")).toBe("mine");
    expect(readdirSync(dir).sort()).toEqual(["1700000000000-aaaaaa", "1700000000000-bbbbbb", "1700000000000-cccccc", "1700000000000-dddddd", "mine"]);
  });

  test("a Trash that is itself a link is neither filled nor emptied", async () => {
    const now = Date.now();
    await entry("old", now, 8 * DAY);
    const real = join(root, "elsewhere");
    renameSync(dir, real);
    symlinkSync(real, dir);
    expect(await expire(now)).toBe(0);
    expect(readdirSync(real)).toHaveLength(1);
    expect((await move()).ok).toBe(false);
    expect(existsSync(wt)).toBe(true);
  });

  const command = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, "run", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv({ TOPICS_HOME: join(root, "home"), HOME: join(root, "home") }) });
    return { code: r.exitCode, out: new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr) };
  };

  for (const gone of [false, true]) {
    test(`one command puts it back${gone ? ", its branch deleted and the repository pruned" : " on its branch"}`, async () => {
      await move();
      forget();
      if (gone) {
        git(repo, "branch", "-D", "topics/own");
        git(repo, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
        expect(git(repo, "gc", "-q", "--prune=now").code).toBe(0);
      }
      const [e] = listTopicsTrash(dir);
      expect(command("list").out).toContain(e!.id);
      const r = command("restore", e!.id);
      expect(r.code, r.out).toBe(0);
      expect(readFileSync(join(wt, "build", "notes.docx"), "utf8")).toBe("only here");
      expect(git(wt, "rev-parse", "HEAD").out).toBe(head);
      expect(git(wt, "status", "--porcelain").out).toBe("");
      expect(git(wt, "symbolic-ref", "--short", "-q", "HEAD").out).toBe(gone ? "" : "topics/own");
      expect(readdirSync(dir)).toEqual([]);
      expect(git(repo, "for-each-ref", "refs/topics").out).toBe("");
    });
  }

  test("something already sits at its place: nothing moves, and the command says so", async () => {
    await move();
    forget();
    mkdirSync(wt);
    writeFileSync(join(wt, "new.txt"), "new");
    const r = command("restore", listTopicsTrash(dir)[0]!.id);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("esiste già");
    expect(listTopicsTrash(dir)).toHaveLength(1);
    expect(readdirSync(wt)).toEqual(["new.txt"]);
  });

  test("once it has gone for good, its commit is no longer held", async () => {
    await move({ now: () => Date.now() - 8 * DAY });
    forget();
    expect(git(repo, "for-each-ref", "--contains", head, "refs/topics").out).not.toBe("");
    expect(await expire(Date.now())).toBe(1);
    expect(git(repo, "for-each-ref", "refs/topics").out).toBe("");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("the door: with no Trash of the system the folder goes to Topics' one, with the card of its row", async () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE topics (id TEXT, worktree_id TEXT)");
    db.run("CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT)");
    db.run("INSERT INTO topics VALUES ('t', 'wt-1')");
    db.run("INSERT INTO tasks VALUES ('card-9', 'done', 0, 't')");
    // The e2e server never fills the Trash of whoever runs it: the same answer as a system without one.
    const r = await folderTrash(db, { TOPICS_E2E: "1", TOPICS_HOME: join(root, "home") })(wt, { repo, branch: "topics/own", worktreeId: "wt-1" });
    expect(r).toMatchObject({ ok: true, via: "topics" });
    expect(listTopicsTrash(dir)[0]).toMatchObject({ from: wt, task: "card-9" });
    db.close();
  });

  test("the boots give every road the same door, and empty Topics' Trash on the GC's timer", () => {
    const boot = readServerSource();
    expect(boot.match(/trash: folderTrash\(ctx\.db\),/g)).toHaveLength(2);
    expect(boot).toContain("const cardTrash = folderTrash(ctx.db);");
    expect(boot).toContain("deleteWorktree: async (worktreeId) => { await ctx.worktreeManager.delete(worktreeId, { toTrash: folderTrash(ctx.db) }); }");
    expect(boot).toMatch(/const gcRound = \(\) => \{[^\n]*emptyTopicsTrash\(\);/);
  });
});
