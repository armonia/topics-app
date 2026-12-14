/**
 * The birth of a sub-agent's own checkout, with a fake manager and a fake store:
 * base ref from `main`, a wait that must end in `ready`, and the project
 * resolved from a directory that may itself be a worktree.
 * @covers WORKTREE-14, WORKTREE-08, WORKTREE-STD-04
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { cargoTargetDir, cargoTargetEnv, createAgentWorktree, reviveAgentWorktree, resolveAgentProject, worktreeCargoEnv, type AgentWorktreeDeps } from "./worktree-for-agent";

function fakeDeps(over: Partial<AgentWorktreeDeps> = {}) {
  const calls: { create: unknown[]; awaited: unknown[]; warned: string[] } = { create: [], awaited: [], warned: [] };
  const deps: AgentWorktreeDeps = {
    projectPath: () => null,
    create: async (input) => {
      calls.create.push(input);
      return { id: "wt-new" };
    },
    awaitMaterialisation: async (id, timeoutMs) => {
      calls.awaited.push({ id, timeoutMs });
      return { id, status: "ready" };
    },
    warn: (reason) => calls.warned.push(reason),
    ...over,
  };
  return { deps, calls };
}

describe("createAgentWorktree", () => {
  test("creates a branch worktree and returns its id once ready", async () => {
    const { deps, calls } = fakeDeps({ projectPath: () => null });
    const id = await createAgentWorktree(deps, "proj-1", 12_345);
    expect(id).toBe("wt-new");
    expect(calls.create).toEqual([{ projectId: "proj-1", mode: "branch", baseRef: "HEAD" }]);
    expect(calls.awaited).toEqual([{ id: "wt-new", timeoutMs: 12_345 }]);
  });

  test("a project without a repo path falls back to HEAD and says so", async () => {
    const { deps, calls } = fakeDeps();
    await createAgentWorktree(deps, "proj-1", 1000);
    expect(calls.warned.length).toBe(1);
    expect(calls.warned[0]).toContain("HEAD");
  });

  test("a materialisation that never reaches ready throws with the status", async () => {
    const { deps } = fakeDeps({
      awaitMaterialisation: async (id) => ({ id, status: "error", errorMessage: "git said no" }),
    });
    // A half-born checkout is not a directory to hand a child: the caller has to
    // see the failure, not receive a path that may not exist.
    await expect(createAgentWorktree(deps, "proj-1", 1000)).rejects.toThrow(/error git said no/);
  });
});

describe("resolveAgentProject", () => {
  const lookup = {
    getByPath: (path: string) => (path === "/repo/foo" ? { id: "proj-foo" } : null),
    getByAbsPath: (absPath: string) => (absPath === "/wt/foo/kind-tower" ? { projectId: "proj-foo" } : null),
  };

  test("the requested cwd wins over the parent's", () => {
    const out = resolveAgentProject({ cwd: "/repo/foo", parentCwd: "/wt/foo/kind-tower" }, lookup);
    expect(out).toEqual({ ok: true, projectStoreId: "proj-foo" });
  });

  test("a parent standing inside a worktree resolves through that worktree", () => {
    // This is the common case, not the exotic one: the parent is often a card's
    // agent, whose cwd is a checkout `projects.path` has never heard of.
    const out = resolveAgentProject({ parentCwd: "/wt/foo/kind-tower" }, lookup);
    expect(out).toEqual({ ok: true, projectStoreId: "proj-foo" });
  });

  test("the topic's cwd is the last resort", () => {
    const out = resolveAgentProject({ cwd: "/elsewhere", topicCwd: "/repo/foo" }, lookup);
    expect(out).toEqual({ ok: true, projectStoreId: "proj-foo" });
  });

  test("no candidate places a project, and the refusal names the paths", () => {
    const out = resolveAgentProject({ cwd: "/elsewhere", parentCwd: "/nowhere" }, lookup);
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error("expected a refusal");
    expect(out.refusal).toContain("/elsewhere");
    expect(out.refusal).toContain("/nowhere");
  });

  test("with no directory at all the refusal still reads", () => {
    const out = resolveAgentProject({}, lookup);
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error("expected a refusal");
    expect(out.refusal).toBeTruthy();
  });
});

describe("CARGO_TARGET_DIR: one Rust build directory per project", () => {
  test("shared mode points every worktree of a project at {root}/_cache/cargo/{slug}", () => {
    expect(cargoTargetDir("/wt", "acme")).toBe("/wt/_cache/cargo/acme");
    expect(cargoTargetEnv({ mode: "shared", root: "/wt", slug: "acme" })).toEqual({ CARGO_TARGET_DIR: "/wt/_cache/cargo/acme" });
  });

  test("per-worktree mode leaves cargo alone, and so does a project with no usable slug", () => {
    expect(cargoTargetEnv({ mode: "per-worktree", root: "/wt", slug: "acme" })).toEqual({});
    expect(cargoTargetEnv({ mode: "shared", root: "/wt", slug: "" })).toEqual({});
    expect(cargoTargetEnv({ mode: "shared", root: "/wt", slug: "../.." })).toEqual({});
  });

  test("a slug cannot climb out of the cache folder", () => {
    expect(cargoTargetDir("/wt", "a/../b")).toBe("/wt/_cache/cargo/a-..-b");
  });

  function dbWith(absPath: string): Database {
    const db = new Database(":memory:");
    db.run("CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT)");
    db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT, abs_path TEXT)");
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, worktree_id TEXT)");
    db.run("INSERT INTO projects VALUES ('p1', 'acme')");
    db.run("INSERT INTO worktrees VALUES ('w1', 'p1', ?)", [absPath]);
    db.run("INSERT INTO topics VALUES ('t1', 'topic:t1', 'w1')");
    return db;
  }
  const opts = { mode: "shared" as const, root: "/wt", defaultRoot: "/wt-default" };

  test("the agent of a Topics worktree gets the variable, read from its topic", () => {
    expect(worktreeCargoEnv(dbWith("/wt/acme/kind-tower"), "topic:t1", opts)).toEqual({ CARGO_TARGET_DIR: "/wt/_cache/cargo/acme" });
    // A checkout still under the default root after the setting moved the root is ours too.
    expect(worktreeCargoEnv(dbWith("/wt-default/acme/old"), "topic:t1", opts)).toEqual({ CARGO_TARGET_DIR: "/wt/_cache/cargo/acme" });
  });

  test("an adopted worktree of another tool, a chat with no worktree and a broken database get nothing", () => {
    expect(worktreeCargoEnv(dbWith("/home/someone/.claude/worktrees/x"), "topic:t1", opts)).toEqual({});
    expect(worktreeCargoEnv(dbWith("/wt/acme/kind-tower"), "topic:other", opts)).toEqual({});
    expect(worktreeCargoEnv(new Database(":memory:"), "topic:t1", opts)).toEqual({});
  });

  test("per-worktree mode in the settings turns the injection off", () => {
    expect(worktreeCargoEnv(dbWith("/wt/acme/kind-tower"), "topic:t1", { ...opts, mode: "per-worktree" })).toEqual({});
  });
});

describe("reviveAgentWorktree", () => {
  function repo() {
    const { mkdtempSync, writeFileSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const root = mkdtempSync(join(tmpdir(), "revive-"));
    const run = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout.toString();
    };
    const origin = join(root, "origin.git"), main = join(root, "repo");
    run(root, "init", "-q", "--bare", "-b", "main", origin);
    run(root, "clone", "-q", origin, main);
    run(main, "config", "user.email", "t@t"); run(main, "config", "user.name", "t");
    writeFileSync(join(main, "f.txt"), "base\n"); run(main, "add", "."); run(main, "commit", "-qm", "base");
    run(main, "push", "-q", "origin", "HEAD:main");
    run(main, "checkout", "-q", "-b", "topics/prev");
    writeFileSync(join(main, "f.txt"), "card\n"); run(main, "commit", "-qam", "card");
    run(main, "checkout", "-q", "main");
    return { root, main, run, join, writeFileSync, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }
  function deps(g: ReturnType<typeof repo>): AgentWorktreeDeps {
    const dir = g.join(g.root, "wt");
    return {
      projectPath: () => g.main,
      create: async (input) => { g.run(g.main, "worktree", "add", "-q", dir, input.resumeBranch!); return { id: "w1", absPath: dir }; },
      awaitMaterialisation: async (id) => ({ id, status: "ready", absPath: dir }),
    };
  }

  test("a conflicting merge of origin/main is aborted, checked, and the files returned", async () => {
    const g = repo();
    try {
      g.writeFileSync(g.join(g.main, "f.txt"), "main moved\n");
      g.run(g.main, "commit", "-qam", "main moved"); g.run(g.main, "push", "-q", "origin", "main");
      g.run(g.main, "fetch", "-q", "origin");
      const r = await reviveAgentWorktree(deps(g), "p", "topics/prev", 1000, { baseBranch: "main" });
      expect(r).toEqual({ worktreeId: "w1", mergeConflict: ["f.txt"] });
      const wt = g.join(g.root, "wt");
      expect(Bun.spawnSync(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: wt, env: gitEnv() }).exitCode).not.toBe(0);
      expect(g.run(wt, "log", "-1", "--format=%s").trim()).toBe("card");
    } finally { g.cleanup(); }
  });

  test("a clean merge brings origin/main in, no conflict reported", async () => {
    const g = repo();
    try {
      g.writeFileSync(g.join(g.main, "other.txt"), "x\n");
      g.run(g.main, "add", "."); g.run(g.main, "commit", "-qm", "other"); g.run(g.main, "push", "-q", "origin", "main");
      g.run(g.main, "fetch", "-q", "origin");
      const r = await reviveAgentWorktree(deps(g), "p", "topics/prev", 1000, { baseBranch: "main" });
      expect(r.mergeConflict).toEqual([]);
      expect(Bun.spawnSync(["git", "merge-base", "--is-ancestor", "origin/main", "HEAD"], { cwd: g.join(g.root, "wt"), env: gitEnv() }).exitCode).toBe(0);
    } finally { g.cleanup(); }
  });
});
