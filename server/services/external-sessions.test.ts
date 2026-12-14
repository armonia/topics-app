/**
 * @covers KANBAN-20
 * @covers WORKTREE-STD-15
 */
import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { censusWorkerSpec, createExternalSessionsService, workerScan } from "./external-sessions";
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

describe("external sessions service - an expired census is refreshed off the loop", () => {
  test("after the first read the scan is never run inline: the old census is served until the new one lands", async () => {
    let asyncScans = 0;
    let release: (v: ExternalClaudeSession[]) => void = () => {};
    const h = make(() => [session()], {
      scanAsync: () => { asyncScans++; return new Promise((r) => { release = r; }); },
    });
    expect(h.svc.activeAt("/repo")).toHaveLength(1);
    expect(h.scans()).toBe(1);

    h.tick(11_000);
    // Expired: served at once from the previous census, one background scan.
    expect(h.svc.activeAt("/repo")).toHaveLength(1);
    expect(h.svc.activeAt("/repo")).toHaveLength(1);
    expect(h.scans()).toBe(1);
    expect(asyncScans).toBe(1);

    release([session({ sessionId: "s2", projectId: null })]);
    await Promise.resolve(); await Promise.resolve();
    const list = h.svc.list();
    expect(list.map((s) => s.sessionId)).toEqual(["s2"]);
    // The board id is put back on this side of the worker.
    expect(list[0]!.projectId).toBe("p:/repo");
  });

  test("the real worker answers the same census as the inline scan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "census-worker-"));
    try {
      mkdirSync(join(dir, "-repo"), { recursive: true });
      writeFileSync(join(dir, "-repo", "abc.jsonl"), JSON.stringify({ cwd: "/repo", gitBranch: "main", entrypoint: "cli" }) + "\n");
      const svc = createExternalSessionsService({
        knownSessionIds: () => [], candidatePaths: () => ["/repo"], projectIdFor: (p) => `p:${p}`, projectsDir: dir, ttlMs: 0,
      });
      const first = svc.list().filter((s) => s.sessionId === "abc");
      expect(first).toHaveLength(1);
      svc.list();
      for (let i = 0; i < 100 && svc.list().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 300));
      expect(svc.list().filter((s) => s.sessionId === "abc")).toEqual(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("external sessions service - a broken or hung worker never freezes the census", () => {
  // Lets the whole background-scan promise chain settle, however many links it has.
  const flush = () => new Promise((r) => setTimeout(r, 0));

  test("a failed background scan falls back to one inline scan", async () => {
    let n = 0;
    const h = make(() => [session({ sessionId: `s${++n}` })], {
      scanAsync: () => Promise.reject(new Error("ModuleNotFound")),
    });
    expect(h.svc.list().map((s) => s.sessionId)).toEqual(["s1"]);
    h.tick(11_000);
    h.svc.list();
    await flush();
    expect(h.svc.list().map((s) => s.sessionId)).toEqual(["s2"]);
  });

  test("a throw while building the background request never leaves the census stuck", async () => {
    let n = 0;
    let failKnown = false;
    let asyncScans = 0;
    const h = make(() => [session({ sessionId: `s${++n}` })], {
      knownSessionIds: () => { if (failKnown) { failKnown = false; throw new Error("SQLITE_BUSY"); } return []; },
      scanAsync: async () => { asyncScans++; return [session({ sessionId: `a${asyncScans}` })]; },
    });
    expect(h.svc.list().map((s) => s.sessionId)).toEqual(["s1"]);
    h.tick(11_000);
    failKnown = true;
    expect(() => h.svc.list()).not.toThrow();
    await flush();
    // The inline fallback ran, and the next expiry starts a background scan again.
    expect(h.svc.list().map((s) => s.sessionId)).toEqual(["s2"]);
    h.tick(11_000);
    h.svc.list();
    await flush();
    expect(asyncScans).toBe(1);
    expect(h.svc.list().map((s) => s.sessionId)).toEqual(["a1"]);
  });

  const scanOpts = (dir: string) => ({ knownSessionIds: new Set<string>(), candidatePaths: [], projectIdFor: () => "", projectsDir: dir, worktreeRoot: "", nowMs: NOW });

  test("a worker that never answers is terminated after the timeout and the next request gets a fresh one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "census-hang-"));
    try {
      const hang = join(dir, "hang.ts");
      writeFileSync(hang, "self.onmessage = () => {};\n");
      const logs: string[] = [];
      const scan = workerScan(dir, (m) => { logs.push(m); }, { spec: hang, timeoutMs: 200 });
      const t0 = Date.now();
      await expect(scan(scanOpts(dir))).rejects.toThrow(/timed out/);
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(logs.some((m) => m.includes("terminating"))).toBe(true);
      await expect(scan(scanOpts(dir))).rejects.toThrow(/timed out/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a worker that cannot be loaded rejects instead of waiting forever", async () => {
    const dir = mkdtempSync(join(tmpdir(), "census-missing-"));
    try {
      const scan = workerScan(dir, () => undefined, { spec: join(dir, "nope.ts"), timeoutMs: 10_000 });
      await expect(scan(scanOpts(dir))).rejects.toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inside a compiled binary the worker is addressed as a build entrypoint", () => {
    expect(censusWorkerSpec("file:///$bunfs/root/topics-server")).toBe("./lib/external-sessions-worker.ts");
    expect(censusWorkerSpec("file:///B:/~BUN/root/topics-server.exe")).toBe("./lib/external-sessions-worker.ts");
    expect(censusWorkerSpec("file:///B:/%7EBUN/root/topics-server.exe")).toBe("./lib/external-sessions-worker.ts");
    expect(censusWorkerSpec("file:///app/server/services/external-sessions.ts")).toBe("file:///app/server/lib/external-sessions-worker.ts");
  });
});
