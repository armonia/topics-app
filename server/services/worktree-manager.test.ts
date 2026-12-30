/**
 * THE FOLDER BEFORE THE ROW, on real git.
 *
 * Until 2026-09-03 the delete ran `git worktree remove --force` and, when git
 * refused, wrote a `console.warn` and deleted the row anyway. The row is the
 * ONLY handle the sweep has on a folder: once gone, a repo copy of hundreds
 * of MB is invisible to every round, and the human learns of it from a full
 * disk. Measured on `sage-well`: 137 MB for a task closed and already on
 * main, with the git registration lost (`.git` pointing at a missing
 * `.git/worktrees/<name>`) and thus a `worktree remove` exiting 128 forever.
 *
 * Two lines not to get wrong:
 *  - git refuses but the folder can be removed: we remove it, then the row;
 *  - the folder CANNOT be removed: the row stays, we throw, we notify.
 *
 * No real worktree is touched: repo and folders live in a `mkdtemp`.
 *
 * @covers WORKTREE-12
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, chmodSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyWorktreeSource, createWorktreeManager, WorktreeOperationError, WorktreeRefusalError, type WorktreeManagerGcDeps } from "./worktree-manager";
import type { WorktreeStore } from "./worktree-store";
import type { ProjectStore } from "./project-store";
import type { AppContext, Worktree } from "../types";
import type { NotificationRecordInput } from "../../shared/notification-log";
import { gitEnv } from "../../tests/setup/bun-test-preload";

function git(cwd: string, ...args: string[]): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim(), err: new TextDecoder().decode(r.stderr).trim() };
}

const fakeCtx = () => ({ broadcastToAll: () => {} }) as unknown as AppContext;
let repoForStore = "";
const fakeProjectStore = () =>
  ({ get: () => ({ path: repoForStore, id: "proj-1", name: "proj", slug: "proj" }) }) as unknown as ProjectStore;

describe("worktree-manager.del(): la cartella prima della riga", () => {
  let root: string, repo: string, wtBase: string;
  let restoreModes: Array<() => void>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wt-mgr-"));
    repo = join(root, "repo");
    repoForStore = repo;
    wtBase = join(root, "worktrees");
    mkdirSync(wtBase, { recursive: true });
    git(root, "init", "--quiet", "repo");
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    restoreModes = [];
    // The manager reads its root when it is built and removes only what is
    // under it: the folders `mount` makes live there.
    const origRoot = process.env.TOPICS_WORKTREES_DIR;
    process.env.TOPICS_WORKTREES_DIR = wtBase;
    restoreModes.push(() => { if (origRoot === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = origRoot; });
  });
  afterEach(() => {
    for (const r of restoreModes.splice(0)) { try { r(); } catch { /* best-effort */ } }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  function mount(name: string): string {
    const absPath = join(wtBase, "proj", name);
    mkdirSync(join(wtBase, "proj"), { recursive: true });
    expect(git(repo, "worktree", "add", "-q", "-b", `topics/${name}`, absPath, "main").code).toBe(0);
    return absPath;
  }

  function manager(wt: { id: string; absPath: string; branchName: string }, over: {
    onDelete?: () => void; notify?: (i: NotificationRecordInput) => void;
  } = {}) {
    const row = {
      id: wt.id, projectId: "proj-1", absPath: wt.absPath, branchName: wt.branchName, mode: "branch" as const,
      name: wt.absPath.split("/").pop()!, status: "ready" as const, baseRef: "main",
      isPushed: false, branchRenamed: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), errorMessage: null,
    };
    const deleted: string[] = [];
    const gcDeps: WorktreeManagerGcDeps = { notify: over.notify };
    const m = createWorktreeManager(
      fakeCtx(),
      {
        projectStore: fakeProjectStore(),
        worktreeStore: {
          get: () => row, delete: (id: string) => { deleted.push(id); return true; },
          list: () => [], listNamesForProject: () => new Set(), create: () => row, update: () => row,
        } as unknown as WorktreeStore,
      },
      gcDeps,
    );
    return { m, deleted };
  }

  test("registrazione git persa: `worktree remove` esce 128, la cartella la togliamo noi, POI la riga", async () => {
    const absPath = mount("sage-well");
    // The production fault, reproduced: git loses the registration but the
    // folder stays, its `.git` pointing into the void.
    rmSync(join(repo, ".git", "worktrees", "sage-well"), { recursive: true, force: true });
    expect(git(repo, "worktree", "remove", "--force", absPath).code).not.toBe(0);
    expect(existsSync(absPath)).toBe(true);

    const { m, deleted } = manager({ id: "w1", absPath, branchName: "topics/sage-well" });
    const ok = await m.delete("w1");

    expect(ok).toBe(true);
    // THE LINE THAT COUNTS: before the fix the folder stayed and the row vanished.
    expect(existsSync(absPath)).toBe(false);
    expect(deleted).toEqual(["w1"]);
    // The branch of a `branch`-mode worktree goes as it always did.
    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/topics/sage-well").code).not.toBe(0);
  });

  // root ignores the permission bits: `chmod 0555` does not stop `rm -rf` there
  // (the cloud VM and most containers run as root). Skipped with the reason in
  // the title; as a normal user the test stays able to go red.
  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("cartella che non si puo' togliere: la riga RESTA, il ramo resta, si lancia e si notifica (saltato come root)", async () => {
    const absPath = mount("stuck");
    rmSync(join(repo, ".git", "worktrees", "stuck"), { recursive: true, force: true });
    // Read-only parent: the children can be emptied, the folder itself cannot
    // be unlinked. The portable way to make an `rm -rf` fail.
    const parent = join(wtBase, "proj");
    chmodSync(parent, 0o555);
    restoreModes.push(() => chmodSync(parent, 0o755));

    const notified: NotificationRecordInput[] = [];
    const { m, deleted } = manager({ id: "w2", absPath, branchName: "topics/stuck" }, { notify: (i) => notified.push(i) });

    let thrown: unknown = null;
    try { await m.delete("w2"); } catch (err) { thrown = err; }

    expect(thrown).toBeInstanceOf(WorktreeOperationError);
    expect(existsSync(absPath)).toBe(true);
    expect(deleted).toEqual([]);
    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/topics/stuck").code).toBe(0);
    expect(notified).toHaveLength(1);
    expect(notified[0].body).toContain(absPath);
    expect(notified[0].dedupeKey).toBe(`worktree-rm-failed:${absPath}`);
  }, 10_000);

  test("a folder outside the worktree root (an adopted session's) is only forgotten: folder, registration and branch stay", async () => {
    // Claude Desktop's layout: `<repo>/.claude/worktrees/<name>`, NOT under wtBase.
    const absPath = join(repo, ".claude", "worktrees", "desk-wt");
    expect(git(repo, "worktree", "add", "-q", "-b", "claude/desk-wt", absPath, "main").code).toBe(0);
    writeFileSync(join(absPath, "lavoro.txt"), "non committato\n");
    // A branch-mode row is the worst case: that is the row whose branch gets deleted.
    const { m, deleted } = manager({ id: "w9", absPath, branchName: "claude/desk-wt" });

    expect(await m.delete("w9")).toBe(true);

    expect(deleted).toEqual(["w9"]);
    expect(readFileSync(join(absPath, "lavoro.txt"), "utf-8")).toBe("non committato\n");
    expect(git(repo, "worktree", "list").out).toContain(absPath);
    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/claude/desk-wt").code).toBe(0);
  }, 10_000);

  // 2026-12-02 rule: automatic cleanups never throw away unmerged work.
  const custodyRefs = (): string[] =>
    git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/topics/archive/custody/").out.split("\n").filter(Boolean);

  test("ramo con commit fuori da main: prima del -D automatico la ref di custodia punta alla testa", async () => {
    const absPath = mount("lone-work");
    writeFileSync(join(absPath, "lavoro.txt"), "solo qui\n");
    git(absPath, "add", "-A");
    git(absPath, "commit", "-q", "-m", "lavoro non unito");
    const head = git(absPath, "rev-parse", "HEAD").out;
    const { m, deleted } = manager({ id: "w5", absPath, branchName: "topics/lone-work" });

    expect(await m.delete("w5")).toBe(true);

    expect(deleted).toEqual(["w5"]);
    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/topics/lone-work").code).not.toBe(0);
    const kept = custodyRefs();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^refs\/topics\/archive\/custody\/topics\/lone-work\/\d{4}-\d{2}-\d{2}T\d{6}Z /);
    expect(kept[0]!.split(" ")[1]).toBe(head);
  }, 10_000);

  test("modifica non committata: la rimozione automatica rifiuta, cartella riga e ramo restano", async () => {
    const absPath = mount("dirty-work");
    writeFileSync(join(absPath, "README.md"), "cambiato, mai committato\n");
    const { m, deleted } = manager({ id: "w6", absPath, branchName: "topics/dirty-work" });

    let thrown: unknown = null;
    try { await m.delete("w6"); } catch (err) { thrown = err; }

    expect(thrown).toBeInstanceOf(WorktreeOperationError);
    expect(readFileSync(join(absPath, "README.md"), "utf-8")).toBe("cambiato, mai committato\n");
    expect(deleted).toEqual([]);
    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/topics/dirty-work").code).toBe(0);
  }, 10_000);

  test("solo scarti degli strumenti (.topics-daemon/, graphify-out/): la rimozione automatica procede", async () => {
    const absPath = mount("junk-only");
    mkdirSync(join(absPath, ".topics-daemon"), { recursive: true });
    writeFileSync(join(absPath, ".topics-daemon", "pid"), "123\n");
    mkdirSync(join(absPath, "graphify-out"), { recursive: true });
    writeFileSync(join(absPath, "graphify-out", "g.json"), "{}\n");
    const { m, deleted } = manager({ id: "w9", absPath, branchName: "topics/junk-only" });

    expect(await m.delete("w9")).toBe(true);

    expect(existsSync(absPath)).toBe(false);
    expect(deleted).toEqual(["w9"]);
  }, 10_000);

  test("rinomina in stage da uno scarto a un file vero: la rimozione automatica rifiuta", async () => {
    const absPath = mount("junk-rename");
    mkdirSync(join(absPath, "graphify-out"), { recursive: true });
    writeFileSync(join(absPath, "graphify-out", "a"), "lavoro vero\n");
    git(absPath, "add", "-A");
    git(absPath, "commit", "-q", "-m", "scarto tracciato");
    expect(git(absPath, "mv", "graphify-out/a", "real.ts").code).toBe(0);
    const { m, deleted } = manager({ id: "w10", absPath, branchName: "topics/junk-rename" });

    let thrown: unknown = null;
    try { await m.delete("w10"); } catch (err) { thrown = err; }

    expect(thrown).toBeInstanceOf(WorktreeOperationError);
    expect(readFileSync(join(absPath, "real.ts"), "utf-8")).toBe("lavoro vero\n");
    expect(deleted).toEqual([]);
  }, 10_000);

  test("heldNow: somebody inside when the removal starts, or by its last step, keeps folder, row and branch", async () => {
    const absPath = mount("held");
    const { m, deleted } = manager({ id: "w8", absPath, branchName: "topics/held" });
    for (const heldFrom of [1, 2]) {
      let asked = 0;
      expect(await m.delete("w8", { heldNow: async () => (++asked >= heldFrom ? "processo nella cartella: bun" : null) })).toBe(false);
      expect([asked, existsSync(absPath), deleted.length]).toEqual([heldFrom, true, 0]);
    }
    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/topics/held").code).toBe(0);
    expect(await m.delete("w8", { heldNow: async () => null })).toBe(true);
    expect(existsSync(absPath)).toBe(false);
  });

  test("lo scarto esplicito dell'umano (discard) resta com'era: cartella sporca e ramo vanno", async () => {
    const absPath = mount("human-discard");
    writeFileSync(join(absPath, "README.md"), "da buttare\n");
    const { m, deleted } = manager({ id: "w7", absPath, branchName: "topics/human-discard" });

    expect(await m.delete("w7", { discard: true })).toBe(true);

    expect(existsSync(absPath)).toBe(false);
    expect(deleted).toEqual(["w7"]);
    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/topics/human-discard").code).not.toBe(0);
    expect(custodyRefs()).toEqual([]);
  }, 10_000);

  test("ramo gia' in main: si cancella come prima, nessuna ref di custodia", async () => {
    const absPath = mount("landed");
    writeFileSync(join(absPath, "f.txt"), "unito\n");
    git(absPath, "add", "-A");
    git(absPath, "commit", "-q", "-m", "unito");
    expect(git(repo, "merge", "-q", "--ff-only", "topics/landed").code).toBe(0);
    const { m } = manager({ id: "w8", absPath, branchName: "topics/landed" });

    expect(await m.delete("w8")).toBe(true);

    expect(git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/topics/landed").code).not.toBe(0);
    expect(custodyRefs()).toEqual([]);
  }, 10_000);

  test("isMaterialising: vera finche' la closure di create() non si e' chiusa, poi falsa", async () => {
    let row: Worktree | null = null;
    // The worktree root is read at construction: the variable goes FIRST.
    const orig = process.env.TOPICS_WORKTREES_DIR;
    process.env.TOPICS_WORKTREES_DIR = wtBase;
    try {
      const m = createWorktreeManager(
        fakeCtx(),
        {
          projectStore: fakeProjectStore(),
          worktreeStore: {
            get: () => row, delete: () => true, list: () => [], listNamesForProject: () => new Set(),
            create: (input: Parameters<WorktreeStore["create"]>[0]) => {
              row = { id: "w3", status: "pending", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), isPushed: false, branchRenamed: false, ...input };
              return row;
            },
            update: (_id: string, patch: Partial<Worktree>) => { row = { ...row!, ...patch }; return row; },
          } as unknown as WorktreeStore,
        },
      );
      const created = await m.create({ projectId: "proj-1", name: "fresh", mode: "branch", baseRef: "main" });
      expect(m.isMaterialising(created.id)).toBe(true);
      const done = await m.awaitMaterialisation(created.id, 15_000);
      expect(done.status).toBe("ready");
      expect(m.isMaterialising(created.id)).toBe(false);
      expect(m.isMaterialising("mai-visto")).toBe(false);
    } finally {
      if (orig === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = orig;
    }
  }, 20_000);
});

/** The creations of a project stand in one line: waiting there is not a failure. @covers WORKTREE-24 */
describe("worktree-manager: the line of creations", () => {
  let root: string, repo: string, orig: string | undefined;
  /** The preload of the tests points every hook at nowhere: here one has to run. */
  const hooksVar = Object.keys(process.env).find((k) => k.startsWith("GIT_CONFIG_KEY_") && process.env[k] === "core.hooksPath")?.replace("KEY", "VALUE");
  const noHooks = hooksVar && process.env[hooksVar];
  const rows = new Map<string, Worktree>();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wt-line-"));
    repo = repoForStore = join(root, "repo");
    git(root, "init", "--quiet", "repo");
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    rows.clear();
    orig = process.env.TOPICS_WORKTREES_DIR;
    process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");
    if (hooksVar) process.env[hooksVar] = join(repo, ".git", "hooks");
  });
  afterEach(() => {
    if (hooksVar) process.env[hooksVar] = noHooks;
    if (orig === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = orig;
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  /** `git worktree add` runs this hook, so it stands for a slow or stuck creation. */
  function slowCheckouts(seconds: number): void {
    writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\nsleep ${seconds}\n`);
    chmodSync(join(repo, ".git", "hooks", "post-checkout"), 0o755);
  }

  function manager() {
    return createWorktreeManager(fakeCtx(), {
      projectStore: fakeProjectStore(),
      worktreeStore: {
        get: (id: string) => rows.get(id) ?? null,
        list: () => [...rows.values()],
        listNamesForProject: () => new Set(),
        create: (input: Parameters<WorktreeStore["create"]>[0]) => {
          const row = { id: `w-${input.name}`, status: "pending", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), isPushed: false, branchRenamed: false, ...input } as Worktree;
          rows.set(row.id, row);
          return row;
        },
        update: (id: string, patch: Partial<Worktree>) => {
          const row = { ...rows.get(id)!, ...patch };
          rows.set(id, row);
          return row;
        },
      } as unknown as WorktreeStore,
    });
  }

  const asked = (name: string) => ({ projectId: "proj-1", name, mode: "branch" as const, baseRef: "main" });

  test.skipIf(process.platform === "win32")("a creation waiting in line does not run out of time", async () => {
    // Eight of one second stand in line for longer than the five given to each; one alone has four seconds to spare on a busy machine.
    slowCheckouts(1);
    const m = manager();
    const made = [];
    for (let n = 0; n < 8; n++) made.push(await m.create(asked(`card-${n}`)));
    const ended = await Promise.all(made.map((row) => m.awaitMaterialisation(row.id, 5_000)));
    expect(ended.map((row) => row.status)).toEqual(Array(8).fill("ready"));
  }, 60_000);

  test.skipIf(process.platform === "win32")("a stuck creation still fails, and the one behind it is given up without a folder", async () => {
    slowCheckouts(5);
    const m = manager();
    const stuck = await m.create(asked("stuck"));
    const behind = await m.create(asked("behind"));
    const [first, second] = await Promise.allSettled([stuck, behind].map((row) => m.awaitMaterialisation(row.id, 1_000)));
    expect(String((first as PromiseRejectedResult).reason)).toContain("did not materialise within 1000ms");
    expect(String((second as PromiseRejectedResult).reason)).toContain("never started");
    expect((await m.awaitMaterialisation(stuck.id, 30_000)).status).toBe("ready");
    await new Promise((r) => setTimeout(r, 1_000));
    expect(existsSync(behind.absPath)).toBe(false);
    expect(rows.get(behind.id)!.status).toBe("error");
  }, 30_000);
});

/**
 * THE USER'S HOOK IS ASKED BEFORE THE ROW EXISTS.  @covers HOOKS-02
 *
 * A `worktree-create` hook that exits non-zero refuses the creation, and the
 * refusal must leave nothing behind: not a folder, not a `pending` row for the
 * GC to find later. The fake store counts its `create` calls, which is the
 * whole assertion.
 */
describe("worktree-manager.create(): the worktree-create hook", () => {
  let root: string, repo: string, wtBase: string;
  let origDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wt-mgr-hook-"));
    repo = join(root, "repo");
    repoForStore = repo;
    wtBase = join(root, "worktrees");
    mkdirSync(wtBase, { recursive: true });
    git(root, "init", "--quiet", "repo");
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    origDir = process.env.TOPICS_WORKTREES_DIR;
    process.env.TOPICS_WORKTREES_DIR = wtBase;
  });
  afterEach(() => {
    if (origDir === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = origDir;
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  function managerWith(hooks: { run: (event: string, payload: Record<string, unknown>) => Promise<{ ok: true } | { ok: false; reason: string }> }) {
    const created: unknown[] = [];
    const m = createWorktreeManager(
      fakeCtx(),
      {
        projectStore: fakeProjectStore(),
        worktreeStore: {
          get: () => null, delete: () => true, list: () => [], listNamesForProject: () => new Set(),
          create: (input: unknown) => { created.push(input); return { id: "w9", status: "pending", ...(input as object) } as Worktree; },
          update: (_id: string, patch: Partial<Worktree>) => ({ id: "w9", ...patch }) as Worktree,
        } as unknown as WorktreeStore,
        hooks: hooks as never,
      },
    );
    return { m, created };
  }

  test("a refusing hook: WorktreeRefusalError with its reason, and no row, not even pending", async () => {
    const seen: Array<[string, Record<string, unknown>]> = [];
    const { m, created } = managerWith({
      run: async (event, payload) => { seen.push([event, payload]); return { ok: false, reason: "not on this repo" }; },
    });
    let thrown: unknown = null;
    try {
      await m.create({ projectId: "proj-1", name: "refused", mode: "branch", baseRef: "main" });
    } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(WorktreeRefusalError);
    expect((thrown as Error).message).toBe("not on this repo");
    expect(created).toEqual([]);
    expect(existsSync(join(wtBase, "proj", "refused"))).toBe(false);
    // The hook saw the project as cwd and the name and branch the row would carry.
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe("worktree-create");
    expect(seen[0]![1]).toMatchObject({ hook_event_name: "worktree-create", cwd: repo, worktree_name: "refused", branch_name: "topics/refused" });
  });

  test("an allowing hook: the row is created as before", async () => {
    const { m, created } = managerWith({ run: async () => ({ ok: true }) });
    const row = await m.create({ projectId: "proj-1", name: "allowed", mode: "branch", baseRef: "main" });
    expect(row.id).toBe("w9");
    expect(created).toHaveLength(1);
    // Let the deferred materialisation finish before the folder is removed.
    for (let i = 0; i < 100 && m.isMaterialising("w9"); i++) await new Promise((r) => setTimeout(r, 20));
  }, 10_000);
});

describe("worktree-manager.knownWorktreePort(): only a worktree gets a port", () => {
  test("a managed worktree gets its stable port, a main checkout gets none", () => {
    const now = new Date().toISOString();
    const row = { id: "w1", projectId: "proj-1", absPath: "/srv/wt/proj/sage-well", branchName: "topics/sage-well", createdAt: now } as unknown as Worktree;
    const m = createWorktreeManager(fakeCtx(), {
      projectStore: fakeProjectStore(),
      worktreeStore: { list: () => [row] } as unknown as WorktreeStore,
    });
    expect(m.knownWorktreePort("/srv/wt/proj/sage-well")).toBe(m.portForPath("/srv/wt/proj/sage-well"));
    // The main checkout used to get portForPath too: the port the NEXT worktree claims.
    expect(m.knownWorktreePort("/srv/code/proj")).toBeNull();
  });
});

/**
 * GIT-CRYPT IN A WORKTREE (card 30154f66).
 *
 * git-crypt 0.8.0 looks for its key in `<git-dir>/git-crypt/keys/default`, and a
 * worktree has a git-dir of its own, so the smudge filter run by the checkout
 * inside `git worktree add` exited 1 and the worktree never existed: the
 * dispatcher retried twice and parked the card in backlog.
 *
 * The filter here is a stand-in script with the same contract (exit 1 when the
 * key is missing from the git-dir of the repo it runs in), so the test needs no
 * git-crypt binary. Repo and folders live in a `mkdtemp`.
 */
describe("worktree-manager.create(): a repo with a git-crypt filter", () => {
  let root: string, repo: string, wtBase: string;
  let origDir: string | undefined;

  function initRepo(withKey: boolean) {
    git(root, "init", "--quiet", "repo");
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    // Windows git runs filters through sh: forward slashes, no CRLF rewriting of the fixture files.
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "config", "core.eol", "lf");
    const filter = join(root, "fake-git-crypt").replace(/\\/g, "/");
    writeFileSync(filter, '#!/bin/sh\ntest -f "$(git rev-parse --absolute-git-dir)/git-crypt/keys/default" || { echo "git-crypt: Error: Unable to open key file" >&2; exit 1; }\ncat\n');
    chmodSync(filter, 0o755);
    git(repo, "config", "filter.git-crypt.smudge", filter);
    git(repo, "config", "filter.git-crypt.clean", filter);
    git(repo, "config", "filter.git-crypt.required", "true");
    writeFileSync(join(repo, ".gitattributes"), "AGENTS.md filter=git-crypt\n");
    writeFileSync(join(repo, "AGENTS.md"), "agent rules\n");
    // The commit runs the clean filter, which needs the key; a locked repo loses it right after.
    const key = join(repo, ".git", "git-crypt", "keys", "default");
    mkdirSync(join(repo, ".git", "git-crypt", "keys"), { recursive: true });
    writeFileSync(key, "key");
    git(repo, "add", "-A");
    expect(git(repo, "commit", "-q", "-m", "base").code).toBe(0);
    if (!withKey) rmSync(key);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wt-mgr-crypt-"));
    repo = join(root, "repo");
    repoForStore = repo;
    wtBase = join(root, "worktrees");
    mkdirSync(wtBase, { recursive: true });
    origDir = process.env.TOPICS_WORKTREES_DIR;
    process.env.TOPICS_WORKTREES_DIR = wtBase;
  });
  afterEach(() => {
    if (origDir === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = origDir;
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  async function createAndSettle(name: string, mode: "branch" | "reuse" | "detached" = "branch") {
    const patches: Array<Partial<Worktree>> = [];
    const m = createWorktreeManager(fakeCtx(), {
      projectStore: fakeProjectStore(),
      worktreeStore: {
        get: () => null, delete: () => true, list: () => [], listNamesForProject: () => new Set(),
        create: (input: unknown) => ({ id: "w9", status: "pending", ...(input as object) }) as Worktree,
        update: (_id: string, patch: Partial<Worktree>) => { patches.push(patch); return { id: "w9", ...patch } as Worktree; },
      } as unknown as WorktreeStore,
    });
    await m.create({ projectId: "proj-1", name, mode, baseRef: "main" });
    for (let i = 0; i < 250 && m.isMaterialising("w9"); i++) await new Promise((r) => setTimeout(r, 20));
    return { abs: join(wtBase, "proj", name), status: patches.at(-1)?.status, error: patches.at(-1)?.errorMessage };
  }

  test("the key lives in the common dir only: worktree add succeeds and AGENTS.md reads, in branch and detached modes", async () => {
    initRepo(true);
    for (const [name, mode] of [["by-branch", "branch"], ["by-detach", "detached"]] as const) {
      const r = await createAndSettle(name, mode);
      expect(r.error ?? null).toBeNull();
      expect(r.status).toBe("ready");
      expect(readFileSync(join(r.abs, "AGENTS.md"), "utf8")).toBe("agent rules\n");
      expect(git(r.abs, "status", "--porcelain").out).toBe("");
    }
  }, 20_000);

  test("removing the worktree leaves the repo's key alone", async () => {
    initRepo(true);
    const r = await createAndSettle("keeper");
    expect(r.status).toBe("ready");
    // Topics' own lock is on every checkout it makes; delete lifts it, a bare `git` has to do the same.
    git(repo, "worktree", "unlock", r.abs);
    expect(git(repo, "worktree", "remove", "--force", r.abs).code).toBe(0);
    expect(existsSync(join(repo, ".git", "git-crypt", "keys", "default"))).toBe(true);
  }, 10_000);

  test("a locked repo (no key anywhere): the row goes to error, no folder and no branch are left to trip the retry", async () => {
    initRepo(false);
    const r = await createAndSettle("locked");
    expect(r.status).toBe("error");
    expect(existsSync(r.abs)).toBe(false);
    expect(git(repo, "branch", "--list", "topics/locked").out).toBe("");
    expect(git(repo, "worktree", "list", "--porcelain").out).not.toContain("locked");
  }, 10_000);

  test("a repo without git-crypt: same single `worktree add` as ever", async () => {
    git(root, "init", "--quiet", "repo");
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    git(repo, "config", "core.autocrlf", "false");
    writeFileSync(join(repo, "AGENTS.md"), "agent rules\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const r = await createAndSettle("plain");
    expect(r.status).toBe("ready");
    expect(readFileSync(join(r.abs, "AGENTS.md"), "utf8")).toBe("agent rules\n");
    expect(existsSync(join(repo, ".git", "worktrees", "plain", "git-crypt"))).toBe(false);
  }, 10_000);
});

/**
 * `classifyWorktreeSource` is the ONE check shared between the refusal thrown
 * here and the board-settings warning (`worktreeReady` in
 * `server/boot/tasks-router.ts`): a project with no `.git` at all is a
 * different cause ("no-git") from a project path that is itself a worktree
 * checkout ("nested-worktree"), and the two need different advice to a human.
 */
describe("classifyWorktreeSource(): no-git vs. already-a-worktree vs. a real repo", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "wt-classify-")); });
  afterEach(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ } });

  test("no .git at all: \"no-git\"", () => {
    const plain = join(root, "plain-folder");
    mkdirSync(plain, { recursive: true });
    expect(classifyWorktreeSource(plain)).toBe("no-git");
  });

  test("a real repo, .git is a directory: \"ok\"", () => {
    const repo = join(root, "repo");
    git(root, "init", "--quiet", "repo");
    expect(classifyWorktreeSource(repo)).toBe("ok");
  });

  test("a worktree checkout, .git is a file: \"nested-worktree\"", () => {
    const repo = join(root, "repo");
    git(root, "init", "--quiet", "repo");
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const nested = join(root, "nested");
    git(repo, "worktree", "add", "-b", "feature", nested, "main");
    expect(classifyWorktreeSource(nested)).toBe("nested-worktree");
  });
});

describe("worktree-manager.create(): refuses from inside an existing worktree", () => {
  test("project path is a worktree checkout: refused with the exact cause, not a generic failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "wt-mgr-nested-"));
    try {
      const repo = join(root, "repo");
      const wtBase = join(root, "worktrees");
      mkdirSync(wtBase, { recursive: true });
      git(root, "init", "--quiet", "repo");
      git(repo, "config", "user.email", "t@t.t");
      git(repo, "config", "user.name", "t");
      git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
      writeFileSync(join(repo, "README.md"), "base\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "base");
      const nested = join(root, "nested");
      git(repo, "worktree", "add", "-b", "feature", nested, "main");

      repoForStore = nested; // the registered project points at the nested checkout
      const origDir = process.env.TOPICS_WORKTREES_DIR;
      process.env.TOPICS_WORKTREES_DIR = wtBase;
      try {
        const m = createWorktreeManager(fakeCtx(), {
          projectStore: fakeProjectStore(),
          worktreeStore: {
            get: () => null, delete: () => true, list: () => [], listNamesForProject: () => new Set(),
            create: () => { throw new Error("should not reach the row insert"); },
            update: (_id: string, patch: Partial<Worktree>) => ({ id: "w9", ...patch }) as Worktree,
          } as unknown as WorktreeStore,
        });
        let thrown: unknown = null;
        try { await m.create({ projectId: "proj-1", name: "fromnested", mode: "branch", baseRef: "main" }); }
        catch (err) { thrown = err; }
        expect(thrown).toBeInstanceOf(WorktreeRefusalError);
        expect((thrown as Error).message).toContain("Cannot create worktrees from inside an existing worktree");
      } finally {
        if (origDir === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = origDir;
      }
    } finally {
      try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });
});
