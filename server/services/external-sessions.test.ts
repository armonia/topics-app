/**
 * @covers KANBAN-20
 * @covers WORKTREE-STD-15
 */
import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExternalSessionsService } from "./external-sessions";
import { scanExternalClaudeSessions, type ExternalClaudeSession } from "../lib/external-claude-sessions";

const NOW = 1_700_000_000_000;

function session(over: Partial<ExternalClaudeSession> = {}): ExternalClaudeSession {
  return {
    sessionId: "s1",
    cwd: "/repo",
    projectPath: "/repo",
    projectId: "p:/repo",
    branch: "main",
    entrypoint: "cli",
    lastActivityMs: NOW - 1000,
    state: "active",
    transcriptPath: "/t/s1.jsonl",
    ...over,
  };
}

function make(sessions: () => ExternalClaudeSession[], over: Partial<Parameters<typeof createExternalSessionsService>[0]> = {}) {
  let scans = 0;
  let clock = NOW;
  const svc = createExternalSessionsService({
    knownSessionIds: () => [],
    candidatePaths: () => ["/repo"],
    projectIdFor: (p) => `p:${p}`,
    now: () => clock,
    scan: (() => { scans++; return sessions(); }) as any,
    ...over,
  });
  return { svc, scans: () => scans, tick: (ms: number) => { clock += ms; } };
}

describe("external sessions service", () => {
  test("caches the scan within the TTL and re-scans after it", () => {
    const h = make(() => [session()]);
    h.svc.list();
    h.svc.list();
    expect(h.scans()).toBe(1);
    h.tick(11_000);
    h.svc.list();
    expect(h.scans()).toBe(2);
  });

  test("a failing scan keeps the previous census (never reads as 'repo free')", () => {
    let boom = false;
    const h = make(() => { if (boom) throw new Error("fs gone"); return [session()]; }, { log: () => {} });
    expect(h.svc.list()).toHaveLength(1);
    boom = true;
    h.tick(11_000);
    expect(h.svc.activeAt("/repo")).toHaveLength(1);
  });

  test("byProject rolls up counts and the newest activity", () => {
    const h = make(() => [
      session({ sessionId: "a", lastActivityMs: NOW - 1000 }),
      session({ sessionId: "b", lastActivityMs: NOW - 5000, state: "idle" }),
      session({ sessionId: "c", cwd: "/other", projectPath: "/other", projectId: "p:/other" }),
    ]);
    expect(h.svc.byProject()).toEqual([
      { projectId: "p:/repo", projectPath: "/repo", total: 2, active: 1, lastActivityMs: NOW - 1000 },
      { projectId: "p:/other", projectPath: "/other", total: 1, active: 1, lastActivityMs: NOW - 1000 },
    ]);
  });

  test("activeAt matches subdirectories, ignores idle and sibling name prefixes", () => {
    const h = make(() => [
      session({ sessionId: "deep", cwd: "/repo/packages/api" }),
      session({ sessionId: "old", cwd: "/repo", state: "idle" }),
      session({ sessionId: "sibling", cwd: "/repo-old" }),
    ]);
    expect(h.svc.activeAt("/repo").map((s) => s.sessionId)).toEqual(["deep"]);
  });

  test("reads share the TTL and no background poll scans the census", async () => {
    let current = [session()];
    const h = make(() => current, { ttlMs: 10 });
    expect(h.svc.list()).toHaveLength(1);
    current = [session({ state: "idle" })];
    h.tick(11);
    await Bun.sleep(20);
    expect(h.scans()).toBe(1);
    current = [session({ state: "idle" })];
    expect(h.svc.activeAt("/repo")).toHaveLength(0);
    expect(h.svc.byProject()[0]).toMatchObject({ total: 1, active: 0 });
    expect(h.svc.list()).toHaveLength(1);
    expect(h.svc.list().filter((item) => item.state === "active")).toHaveLength(0);
    expect(h.scans()).toBe(2);

    current = [session()];
    h.tick(5);
    expect(h.svc.activeAt("/repo")).toHaveLength(0);
    expect(h.svc.byProject()[0]).toMatchObject({ total: 1, active: 0 });
    expect(h.svc.list()).toHaveLength(1);
    expect(h.svc.list().filter((item) => item.state === "active")).toHaveLength(0);
    expect(h.scans()).toBe(2);
  });

  test("activeInside sees a terminal session working inside a Topics worktree; activeAt keeps calling it Topics' own", () => {
    const base = mkdtempSync(join(tmpdir(), "ext-inside-"));
    try {
      const root = join(base, "worktrees");
      const inRoot = join(root, "proj", "my-worktree");
      const projectsDir = join(base, "claude-projects");
      mkdirSync(inRoot, { recursive: true });
      for (const id of ["term-in-root", "agent-of-topics"]) {
        mkdirSync(join(projectsDir, id), { recursive: true });
        const line = { type: "user", sessionId: id, cwd: inRoot, timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } };
        writeFileSync(join(projectsDir, id, `${id}.jsonl`), JSON.stringify(line) + "\n");
      }
      const svc = createExternalSessionsService({
        knownSessionIds: () => ["agent-of-topics"],
        candidatePaths: () => [],
        projectIdFor: (p) => `p:${p}`,
        projectsDir,
        worktreeRoot: root,
        scan: scanExternalClaudeSessions,
      });
      // The roster still decides: Topics' own agent is never an external holder.
      expect(svc.activeInside(inRoot).map((s) => s.sessionId)).toEqual(["term-in-root"]);
      expect(svc.activeAt(inRoot)).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("one disk scan for both views", () => {
  test("list and activeInside share a single scan per TTL", () => {
    const root = "/wt";
    const inRoot = session({ sessionId: "claude-in-root", cwd: "/wt/p/x", transcriptPath: "/cp/a/claude-in-root.jsonl" });
    const jcodeInRoot = session({ sessionId: "jcode-in-root", cwd: "/wt/p/y", transcriptPath: "/home/.jcode/sessions/j.json" });
    const outside = session({ sessionId: "out" });
    const h = make(() => [inRoot, jcodeInRoot, outside], { worktreeRoot: root, projectsDir: "/cp" });
    expect(h.svc.list().map((s) => s.sessionId)).toEqual(["jcode-in-root", "out"]);
    expect(h.svc.activeInside("/wt/p").map((s) => s.sessionId)).toEqual(["claude-in-root", "jcode-in-root"]);
    expect(h.scans()).toBe(1);
  });
});
