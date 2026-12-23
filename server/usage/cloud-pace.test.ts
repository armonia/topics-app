/**
 * The cloud spending pace gate (card 5837be63).
 *
 * @covers KANBAN-132, KANBAN-CLOUD-PACE-01
 */
import { describe, expect, test } from "bun:test";
import { cloudPace, cloudPaceHoldReason, paceBypass, paceWaitReason } from "./cloud-pace";
import type { QuotaHistorySample } from "./person-usage";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-26T12:00:00Z");
const sec = (ms: number) => Math.floor(ms / 1000);

function series(account: string, from: number, to: number, resetsAtMs: number): QuotaHistorySample[] {
  const key = `claude|${account}|7d`;
  return [3, 2, 1, 0].map((h) => ({
    t: sec(NOW - h * HOUR),
    s: { [key]: from + ((to - from) * (3 - h)) / 3 },
    r: { [key]: sec(resetsAtMs) },
  }));
}

describe("cloudPace", () => {
  test("an account burning faster than what is left allows is over", () => {
    const p = cloudPace(series("a", 40, 60, NOW + 24 * HOUR), NOW);
    expect(p.over).toBe(true);
    expect(p.lead?.account).toBe("a");
    expect(p.lead?.allowedPerHour).toBe(1.7);
  });

  test("a slow burn is under pace", () => {
    expect(cloudPace(series("a", 10, 11, NOW + 24 * HOUR), NOW).over).toBe(false);
  });

  const merge = (...parts: QuotaHistorySample[][]) => parts[0]!.map((x, i) => ({ t: x.t, s: Object.assign({}, ...parts.map((q) => q[i]!.s)), r: Object.assign({}, ...parts.map((q) => q[i]!.r)) }));

  test("one account over, one under: the cloud goes on with the one under, in the rotation's order", () => {
    const samples = merge(series("fast", 40, 60, NOW + 24 * HOUR), series("idle", 0, 0, NOW + 24 * HOUR));
    const p = cloudPace(samples, NOW, ["fast", "idle"]);
    expect(p.lead?.account).toBe("idle");
    expect(p.over).toBe(false);
  });

  test("every open account over: the cloud waits and the reason names each", () => {
    const samples = merge(series("fast", 40, 60, NOW + 24 * HOUR), series("quick", 50, 70, NOW + 24 * HOUR));
    const p = cloudPace(samples, NOW, ["fast", "quick"]);
    expect(p.over).toBe(true);
    expect(paceWaitReason(p)).toContain("fast brucia 6.7");
    expect(paceWaitReason(p)).toContain("quick brucia 6.7");
  });

  test("only one open account and it is over: the cloud waits, as before", () => {
    // `spare` is read but not in the rotation (refused or spent): it must not open the gate.
    const samples = merge(series("fast", 40, 60, NOW + 24 * HOUR), series("spare", 0, 0, NOW + 24 * HOUR));
    const p = cloudPace(samples, NOW, ["fast"]);
    expect(p.over).toBe(true);
    expect(paceWaitReason(p)).not.toContain("spare");
  });

  test("an account with no reading neither opens nor shuts the gate", () => {
    const p = cloudPace(series("fast", 40, 60, NOW + 24 * HOUR), NOW, ["unread", "fast"]);
    expect(p.lead?.account).toBe("fast");
    expect(p.over).toBe(true);
  });

  test("a stale reading never leads, and an account at 100% still sets the horizon", () => {
    const hi = series("hi@example.test", 0, 27, NOW + 72 * HOUR);
    const full = series("full@example.test", 100, 100, NOW + 24 * HOUR);
    const p = cloudPace(merge(hi, full), NOW, ["hi@example.test"]);
    expect(p.lead?.account).toBe("hi@example.test");
    // 73 points left, spread to the full account's renewal in 24 h (not hi's own, 72 h).
    expect(p.lead?.allowedPerHour).toBe(3);
    const old = series("old@example.test", 0, 0, NOW + 24 * HOUR).map((x) => ({ ...x, t: x.t - 10 * 3600 }));
    expect(cloudPace([...old, ...hi], NOW).lead?.account).toBe("hi@example.test");
  });

  test("no history: nothing is over", () => {
    const p = cloudPace([], NOW);
    expect(p.lead).toBeNull();
    expect(p.over).toBe(false);
  });
});

describe("a week reading older than a day", () => {
  test("does not throw and the gate still sees the fresh account", () => {
    const hi = series("hi@example.test", 0, 27, NOW + 72 * HOUR);
    const idle = series("idle@example.test", 0, 0, NOW + 24 * HOUR).map((x) => ({ ...x, t: x.t - 48 * 3600 }));
    const p = cloudPace([...idle, ...hi], NOW, ["hi@example.test"]);
    expect(p.accounts.map((a) => a.account)).toEqual(["hi@example.test"]);
    expect(p.over).toBe(true);
  });
});

describe("gate", () => {
  test("high priority bypasses, default does not", () => {
    expect(paceBypass(3)).toBe(true);
    expect(paceBypass(null)).toBe(false);
    expect(cloudPaceHoldReason(4, NOW)).toBeNull();
    // A client's card passes whatever its priority.
    expect(cloudPaceHoldReason(2, NOW, true)).toBeNull();
  });
});

describe("overflow over pace", () => {
  test("a normal card does not go to the cloud, a priority one does", async () => {
    const { pickOverflowMachine } = await import("../services/dispatch-overflow");
    const cloud = { id: "c", name: "Cloud", kind: "cloud" as const, online: true };
    const base = { cloudCredit: true, githubOrigin: true, model: null, load: () => 0 };
    expect(pickOverflowMachine([cloud], { ...base, cloudPaced: true })).toBeNull();
    expect(pickOverflowMachine([cloud], { ...base, cloudPaced: false })?.id).toBe("c");
  });
});

describe("empty run with the same block", () => {
  test("the second one becomes a question instead of a relaunch", async () => {
    const { returnEmptyNodeRunToTodo } = await import("../services/task-dispatcher-remote-node-empty");
    const patches: unknown[] = [];
    const comments = [{ author: "agent", content: "Ho rifatto i controlli, la situazione è la stessa.", kind: "text" }]; // allow-italian: agent words
    const deps = {
      svc: { get: () => ({ comments }), update: (a: { patch: unknown }) => { patches.push(a.patch); return {}; }, addComment: () => undefined } as never,
      releaseAndEmit: () => ({}) as never, emit: () => undefined, log: () => undefined, lastBlock: new Map<string, string>(),
    };
    const task = { id: "t1", machineId: "n", overflowedAt: "x", text: "x", description: null } as never;
    await returnEmptyNodeRunToTodo(deps, task, "Cloud");
    expect(patches.some((p) => (p as { status?: string }).status === "review")).toBe(false);
    expect(await returnEmptyNodeRunToTodo(deps, task, "Cloud")).toBe(true);
    expect(patches.at(-1)).toEqual({ status: "review" });
  });
});

describe("empty run blocks survive a restart", () => {
  test("a block written by one process is read by the next", async () => {
    const { EmptyRunBlocks } = await import("../services/task-dispatcher-remote-node-empty");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "empty-blocks-"));
    try {
      const a = new EmptyRunBlocks(); a.persistTo(join(dir, "b.json")); a.set("t1", "blk");
      const b = new EmptyRunBlocks(); b.persistTo(join(dir, "b.json"));
      expect(b.get("t1")).toBe("blk");
    } finally { rmSync(dir, { recursive: true }); }
  });
});
