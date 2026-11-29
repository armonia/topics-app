/**
 * @covers KANBAN-129
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { runGit } from "../lib/run-git";
import { proveNodeDelivery, type NodeProofDeps } from "./node-delivery-proof";
import { gitDiffNames, hasTouchedUiFiles, writeVisualProof } from "./visual-proof";
import type { PreviewWorktree } from "./preview-manager";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return r.stdout.toString().trim();
}

/** A checkout where a node's branch was only PLANTED: a ref, no worktree, no topic. */
function plantedRepo(touchUi: boolean): string {
  const repo = mkdtempSync(join(tmpdir(), "node-proof-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "spec-flow.completeness.json"), JSON.stringify({ designSystem: { uiRoots: ["client/src"], uiExtensions: [".tsx"] } }));
  mkdirSync(join(repo, "client/src"), { recursive: true });
  writeFileSync(join(repo, "client/src/Foo.tsx"), "export const Foo = () => null;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "update-ref", "refs/remotes/origin/main", "main");
  git(repo, "checkout", "-q", "-b", "topics/from-node");
  writeFileSync(join(repo, touchUi ? "client/src/Foo.tsx" : "notes.md"), "changed by the node\n");
  git(repo, "commit", "-q", "-am", "node work");
  git(repo, "checkout", "-q", "main");
  return repo;
}

function harness(repo: string, over: Partial<NodeProofDeps> = {}) {
  const notes: string[] = [];
  const paths: string[] = [];
  let lent: PreviewWorktree | null = null;
  const deps: NodeProofDeps = {
    repoPathOf: () => repo,
    runGit,
    scratchPath: () => { const p = join(repo, "..", `node-proof-wt-${Date.now()}-${paths.length}`); paths.push(p); return p; },
    floorBlock: () => null,
    lend: (_id, wt) => { lent = wt; return () => { lent = null; }; },
    needsProof: (_id, wt) => hasTouchedUiFiles({ diffNames: gitDiffNames }, { cwd: wt.absPath, baseRef: "origin/main" }),
    // What the preview manager's review preparation does for a card with a worktree.
    prepare: async () => {
      await writeVisualProof(
        { diffNames: gitDiffNames, screenshot: async (_u, out) => { writeFileSync(out, "jpeg"); return true; } },
        { cwd: lent!.absPath, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: lent!.branchName },
      );
    },
    stopPreview: async () => {},
    removeDir: (p) => rmSync(p, { recursive: true, force: true }),
    note: (_id, content) => { notes.push(content); },
    log: () => {},
    ...over,
  };
  return { deps, notes, paths };
}

describe("proveNodeDelivery", () => {
  test("a node delivery touching a .tsx, with no Mac worktree, gets the proof committed on its branch", async () => {
    const repo = plantedRepo(true);
    const tipBefore = git(repo, "rev-parse", "topics/from-node");
    const { deps, notes, paths } = harness(repo);

    const tip = await proveNodeDelivery(deps, { taskId: "t1", projectId: "p1", branch: "topics/from-node" });

    expect(tip).toBeTruthy();
    expect(tip).toBe(git(repo, "rev-parse", "topics/from-node"));
    expect(tip).not.toBe(tipBefore);
    expect(git(repo, "log", "-1", "--format=%s", "topics/from-node")).toContain("D20 visual proof");
    expect(git(repo, "ls-tree", "-r", "--name-only", "topics/from-node")).toContain("visual-proof.json");
    expect(notes).toEqual([]);
    expect(existsSync(paths[0]!)).toBe(false);
  });

  test("no .tsx touched: nothing is written and the worktree is gone", async () => {
    const repo = plantedRepo(false);
    const { deps, paths } = harness(repo);
    const tip = await proveNodeDelivery(deps, { taskId: "t1", projectId: "p1", branch: "topics/from-node" });
    expect(tip).toBeNull();
    expect(existsSync(paths[0]!)).toBe(false);
  });

  test("the worktree is removed even when the preparation throws, and a note says why", async () => {
    const repo = plantedRepo(true);
    const { deps, notes, paths } = harness(repo, { prepare: async () => { throw new Error("no browser here"); } });
    const tip = await proveNodeDelivery(deps, { taskId: "t1", projectId: "p1", branch: "topics/from-node" });
    expect(tip).toBeNull();
    expect(notes[0]).toContain("no browser here");
    expect(existsSync(paths[0]!)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain("node-proof-wt");
  });

  test("a closed memory floor starts no preview and leaves a note", async () => {
    const repo = plantedRepo(true);
    let prepared = false;
    const { deps, notes, paths } = harness(repo, { floorBlock: () => "poca memoria libera", prepare: async () => { prepared = true; } });
    const tip = await proveNodeDelivery(deps, { taskId: "t1", projectId: "p1", branch: "topics/from-node" });
    expect(tip).toBeNull();
    expect(prepared).toBe(false);
    expect(notes[0]).toContain("poca memoria libera");
    expect(existsSync(paths[0]!)).toBe(false);
  });
});
