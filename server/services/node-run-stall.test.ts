/**
 * @covers KANBAN-77
 */
import { describe, expect, test } from "bun:test";
import type { NodeRunReport } from "./node-client";
import { NODE_ALIVE_ONLY_MAX_MS, NODE_STALL_MS, NODE_STALL_OBSERVE_MS, observeRun } from "./node-run-stall";

const H = 3_600_000;

function report(over: Partial<NodeRunReport> = {}): NodeRunReport {
  return {
    status: "todo", dispatchState: null, dispatchError: null, comments: [], deliveryBranch: null,
    deliveryCommit: null, baseSha: null, stat: null, ...over,
  };
}

describe("observeRun", () => {
  const launchedAt = Date.parse("2026-12-13T22:39:16Z");

  test("a run dead for days is stalled once this process has watched it for the window", () => {
    const t0 = launchedAt + 40 * H;
    const first = observeRun(undefined, report(), { now: t0, launchedAt });
    expect(first.stalled).toBe(false);
    const later = observeRun(first.watch, report(), { now: t0 + NODE_STALL_OBSERVE_MS, launchedAt });
    expect(later.stalled).toBe(true);
  });

  test("a run whose report moves is never stalled", () => {
    let now = launchedAt + 10 * H;
    let { watch } = observeRun(undefined, report({ usage: { tokens: 1, cacheReadTokens: 0, costCents: 0 } }), { now, launchedAt });
    for (let tokens = 2; tokens < 20; tokens++) {
      now += 30 * 60_000;
      const r = observeRun(watch, report({ status: "in_progress", usage: { tokens, cacheReadTokens: 0, costCents: 0 } }), { now, launchedAt });
      expect(r.stalled).toBe(false);
      watch = r.watch;
    }
  });

  test("a fresh launch gets the full window even with old comments", () => {
    const now = launchedAt + 60_000;
    const old = report({ comments: [{ id: "c1", author: "agent", content: "x", kind: "comment", createdAt: "2026-12-09T23:25:45Z" }] });
    const first = observeRun(undefined, old, { now, launchedAt });
    expect(observeRun(first.watch, old, { now: now + NODE_STALL_OBSERVE_MS, launchedAt }).stalled).toBe(false);
    expect(observeRun(first.watch, old, { now: launchedAt + NODE_STALL_MS, launchedAt }).stalled).toBe(true);
  });

  test("a recent node comment is a beat", () => {
    const now = launchedAt + 40 * H;
    const fresh = report({ comments: [{ id: "c1", author: "agent", content: "x", kind: "comment", createdAt: new Date(now - H).toISOString() }] });
    const first = observeRun(undefined, fresh, { now, launchedAt });
    expect(observeRun(first.watch, fresh, { now: now + NODE_STALL_OBSERVE_MS, launchedAt }).stalled).toBe(false);
  });

  test("a run in review is left to the delivery path", () => {
    const first = observeRun(undefined, report({ status: "review" }), { now: launchedAt + 40 * H, launchedAt });
    expect(observeRun(first.watch, report({ status: "review" }), { now: launchedAt + 41 * H, launchedAt }).stalled).toBe(false);
  });
});

describe("observeRun with the node's sign of life", () => {
  const launchedAt = Date.parse("2026-12-13T22:39:16Z");

  test("a 3h+ build that prints nothing but keeps a process alive is not stalled", () => {
    const t0 = launchedAt + 4 * H;
    let { watch } = observeRun(undefined, report({ status: "in_progress", aliveAt: t0 }), { now: t0, launchedAt });
    for (let now = t0 + 30 * 60_000; now <= t0 + 6 * H; now += 30 * 60_000) {
      const r = observeRun(watch, report({ status: "in_progress", aliveAt: now }), { now, launchedAt });
      expect(r.stalled).toBe(false);
      watch = r.watch;
    }
  });

  test("a run whose report and sign of life are both still for 3h+ is stalled", () => {
    const t0 = launchedAt + 4 * H;
    const deadAt = launchedAt + 10 * 60_000;
    const first = observeRun(undefined, report({ status: "in_progress", aliveAt: deadAt }), { now: t0, launchedAt });
    const later = observeRun(first.watch, report({ status: "in_progress", aliveAt: deadAt }), { now: t0 + NODE_STALL_OBSERVE_MS, launchedAt });
    expect(later.stalled).toBe(true);
  });

  test("a process stuck in the worktree forever cannot keep the run open past the ceiling", () => {
    const t0 = launchedAt + 4 * H;
    let { watch } = observeRun(undefined, report({ status: "in_progress", aliveAt: t0 }), { now: t0, launchedAt });
    let stalledAt = 0;
    for (let now = t0 + 30 * 60_000; now <= launchedAt + 48 * H && !stalledAt; now += 30 * 60_000) {
      const r = observeRun(watch, report({ status: "in_progress", aliveAt: now }), { now, launchedAt });
      watch = r.watch;
      if (r.stalled) stalledAt = now;
    }
    expect(stalledAt).toBe(launchedAt + NODE_ALIVE_ONLY_MAX_MS);
  });

  test("a run whose report keeps moving is never closed by the ceiling, however long it lasts", () => {
    let { watch } = observeRun(undefined, report({ status: "in_progress", aliveAt: launchedAt }), { now: launchedAt, launchedAt });
    for (let now = launchedAt + H, i = 1; now <= launchedAt + 48 * H; now += H, i++) {
      const r = observeRun(watch, report({ status: "in_progress", aliveAt: now, usage: { tokens: i, cacheReadTokens: 0, costCents: 0 } }), { now, launchedAt });
      watch = r.watch;
      expect(r.stalled).toBe(false);
    }
  });
});
