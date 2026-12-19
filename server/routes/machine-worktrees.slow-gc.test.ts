/**
 * A SLOW CLEANUP ON A NODE IS NOT AN UNREACHABLE NODE.
 *
 * 18/12: `POST /api/machines/<pc>/worktree-gc` answered «unreachable» after
 * about 15 s, twice out of two, and the disk did not change. The node answered
 * only when its pass was over, and on a full disk the pass took longer than the
 * client's status deadline (`NODE_CALL_TIMEOUT_MS`).
 *
 * Here the whole road runs for real: the primary's route, the real node client
 * with its real deadline, and the node's route, joined by a fetch that keeps the
 * abort signal's meaning. Only the pass itself is a stand-in, and it lasts more
 * than 15 s.
 *
 * @covers WORKTREE-STD-11
 */
import { describe, expect, test } from "bun:test";
import type { AppContext } from "../types";
import type { Machine } from "../../shared/types";
import type { WorktreeSummary } from "../../shared/worktree-summary";
import { createNodeWorktreesRouter, type NodeWorktreesDeps } from "./nodes-worktrees";
import { createMachineWorktreesRouter } from "./machine-worktrees";
import { createNodeClient, NODE_CALL_TIMEOUT_MS, type FetchLike } from "../services/node-client";

const SUMMARY: WorktreeSummary = { root: "E:\\wt", count: 40, bytes: 0, rootFreeGb: 10.7, foreign: 0, ghosts: 0, orphans: 0, scanMs: 1, at: "2026-12-18T10:00:00.000Z" };

function matchRoute(pathname: string, pattern: string): Record<string, string> | null {
  const pp = pattern.split("/"), xp = pathname.split("/");
  if (pp.length !== xp.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    if (pp[i]!.startsWith(":")) params[pp[i]!.slice(1)] = decodeURIComponent(xp[i]!);
    else if (pp[i] !== xp[i]) return null;
  }
  return params;
}

function context(): AppContext {
  return {
    db: { query: () => ({ get: () => null, all: () => [] }) },
    json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    matchRoute,
    requestIdentity: () => null,
  } as unknown as AppContext;
}

const PC: Machine = {
  id: "pc", name: "PC", hostname: "pc", arch: "", platform: "win32", daemonVersion: "0", status: "online",
  lastHeartbeatAt: "", lastSeenAt: "", acknowledgedWarnings: {}, baseUrl: "http://pc.test", slots: null,
  createdAt: "", updatedAt: "",
} as Machine;

/**
 * The primary in front of a node whose cleanup pass takes `gcMs`. `answerWaitMs`
 * is the node route's own wait (`undefined` = its default); `legacy` makes the
 * node answer only at the end of its pass, as a node built before this change.
 */
function road(opts: { gcMs: number; answerWaitMs?: number; legacy?: boolean; clientTimeoutMs?: number }) {
  let passes = 0;
  let finished = 0;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const nodeDeps: NodeWorktreesDeps = {
    summary: { current: () => SUMMARY, entries: () => [], refresh: async () => SUMMARY, invalidate: () => {} },
    plan: async () => null,
    runGc: () => {
      passes++;
      return new Promise((resolve) => { timers.push(setTimeout(() => { finished++; resolve({ reaped: 28 }); }, opts.gcMs)); });
    },
    // A legacy node waits for the pass, whatever it takes.
    gcAnswerWaitMs: opts.legacy ? 10 * 60_000 : opts.answerWaitMs,
    settings: () => ({}),
    validate: () => ({ patch: {}, errors: [] }),
    apply: () => {},
  };
  const nodeRouter = createNodeWorktreesRouter(context(), () => nodeDeps);
  // A fetch that is a fetch: the deadline's signal aborts the wait, as on the wire.
  const fetch: FetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const req = new Request(url, { method: init?.method ?? "GET", headers: init?.headers });
    const answer = nodeRouter(req, url, url.pathname, req.method) as Promise<Response | null>;
    const signal = init?.signal;
    const aborted = new Promise<never>((_, reject) => {
      if (!signal) return;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason ?? new DOMException("The operation timed out.", "TimeoutError")), { once: true });
    });
    const res = await Promise.race([answer, aborted]);
    return res ?? new Response("not found", { status: 404 });
  }) as FetchLike;
  const client = createNodeClient({
    fetch, now: () => Date.now(), wait: async () => {}, version: "9.9.9", hostname: "primary",
    ...(opts.clientTimeoutMs !== undefined ? { timeoutMs: opts.clientTimeoutMs } : {}),
  });
  const primary = createMachineWorktreesRouter(context(), () => ({
    local: () => ({ machine: null, summary: null }),
    nodes: () => [PC],
    report: () => ({ supported: true, summary: SUMMARY }),
    tokenOf: () => "tok",
    client,
  }));
  const call = async () => {
    const url = new URL("https://primary.test/api/machines/pc/worktree-gc");
    const t0 = performance.now();
    const res = (await primary(new Request(url, { method: "POST" }), url, url.pathname, "POST"))!;
    return { res, body: await res.json() as Record<string, unknown>, ms: performance.now() - t0 };
  };
  return { call, passes: () => passes, finished: () => finished, stop: () => timers.forEach(clearTimeout) };
}

describe("a node whose cleanup lasts longer than the status deadline", () => {
  test("(c) the primary's worktree-gc answers ok, not «unreachable», while the pass goes on on the node", async () => {
    // The real deadline and the real wait of the node route: nothing shortened.
    const r = road({ gcMs: NODE_CALL_TIMEOUT_MS + 5_000 });
    try {
      const { res, body, ms } = await r.call();
      expect(body.code).not.toBe("unreachable");
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ ok: true, started: true });
      expect(ms).toBeLessThan(NODE_CALL_TIMEOUT_MS);
      // The pass was started once and is still running over there.
      expect(r.passes()).toBe(1);
      expect(r.finished()).toBe(0);
    } finally { r.stop(); }
  }, 30_000);

  test("(c) a pass that ends inside the wait still brings its result back", async () => {
    const r = road({ gcMs: 20, answerWaitMs: 2_000 });
    const { res, body } = await r.call();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, result: { reaped: 28 } });
    expect(body.started).toBeUndefined();
  });

  test("(c) a node of the old build, that answers only at the end, is not cut at the status deadline", async () => {
    // The status deadline shortened to 50 ms stands for the 15 s; the pass outlasts it four times.
    const r = road({ gcMs: 200, legacy: true, clientTimeoutMs: 50 });
    const { res, body } = await r.call();
    expect(body.code).not.toBe("unreachable");
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, result: { reaped: 28 } });
  });
});
