/**
 * The cloud spending pace gate (card 5837be63).
 *
 * @covers KANBAN-132, KANBAN-CLOUD-PACE-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountLoad } from "../providers/claude-cloud/account-load";
import { createRunStore } from "../providers/claude-cloud/run-store";
import { chooseCloudSeats, cloudHoldReason, cloudLaunchAccounts, cloudPace, cloudPaceHoldReason, pacedSlots, paceBypass, resetCloudPaceCache, type CloudSeat } from "./cloud-pace";
import { setCloudPaceMemory } from "./cloud-pace-memory";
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

  test("a stale reading never leads, and an account at 100% still sets the horizon", () => {
    const merge = (...parts: QuotaHistorySample[][]) => parts[0]!.map((x, i) => ({ t: x.t, s: Object.assign({}, ...parts.map((q) => q[i]!.s)), r: Object.assign({}, ...parts.map((q) => q[i]!.r)) }));
    const hi = series("hi@example.test", 0, 27, NOW + 72 * HOUR);
    const full = series("full@example.test", 100, 100, NOW + 24 * HOUR);
    const p = cloudPace(merge(hi, full), NOW);
    expect(p.lead?.account).toBe("hi@example.test");
    // 73 points now and the full account's 100 from 24 h: the two last to hi's renewal (72 h) at 2.4 an hour.
    expect(p.lead?.allowedPerHour).toBe(2.4);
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
    const p = cloudPace([...idle, ...hi], NOW);
    expect(p.accounts.map((a) => a.account)).toEqual(["hi@example.test"]);
    expect(p.over).toBe(true);
  });
});

/** A seat with a renewal in `hours`, and its history: `burn` points over the last three hours. */
function seat(name: string, used: number, hours: number, o: { burn?: number; live?: number } = {}) {
  const resetsAtMs = NOW + hours * HOUR;
  const s: CloudSeat = { name, account: name, blocked: null, live: o.live ?? 0, young: 0, sevenDay: used, weekResetsAtMs: resetsAtMs };
  return { seat: s, history: series(name, used - (o.burn ?? 0), used, resetsAtMs) };
}

function choose(...parts: ReturnType<typeof seat>[]) {
  const samples = parts[0]!.history.map((x, i) => ({ t: x.t, s: Object.assign({}, ...parts.map((p) => p.history[i]!.s)), r: Object.assign({}, ...parts.map((p) => p.history[i]!.r)) }));
  const pace = cloudPace(samples, NOW);
  const seats = parts.map((p) => p.seat);
  return { pace, seats, choice: chooseCloudSeats(pace, seats, NOW) };
}

const allowed = (pace: ReturnType<typeof cloudPace>) => Object.fromEntries(pace.accounts.map((a) => [a.account, a.allowedPerHour]));

describe("the pace of the accounts together", () => {
  // The four accounts as they stood on 25/12: one renews in 18.65 h, three in a week.
  const four = () => [seat("a", 7, 18.65), seat("b", 7, 162), seat("c", 16, 162), seat("d", 44, 162)];

  test("four accounts together never burn past what takes them to their renewals", () => {
    const { pace } = choose(...four());
    const total = Object.values(allowed(pace)).reduce((sum, v) => sum + v, 0);
    // Only what is about to be lost goes fast: the first account's 93 points in 18.65 h. It was 17 an hour.
    expect(total).toBeLessThanOrEqual(5.05);
    expect(total).toBeGreaterThan(4.9);
    // After that renewal the three others and the fresh week still last the remaining 143 h.
    const after = choose(seat("a", 0, 18.65 + 168), seat("b", 7, 162), seat("c", 16, 162), seat("d", 44, 162));
    const rate = Object.values(allowed(after.pace)).reduce((sum, v) => sum + v, 0);
    expect(rate * 162).toBeLessThanOrEqual(93 + 84 + 56 + 100 + 1);
  });

  test("a renewal close by raises the share of the account that expires, not of the others", () => {
    const far = choose(seat("a", 20, 100), seat("b", 20, 100));
    expect(allowed(far.pace)).toEqual({ a: 0.8, b: 0.8 });
    const near = choose(seat("a", 20, 10), seat("b", 20, 100));
    expect(allowed(near.pace).a).toBe(8);
    expect(allowed(near.pace).b).toBeLessThanOrEqual(0.8);
    expect(near.choice.open[0]).toBe("a");
  });
});

describe("the sessions the cloud takes now", () => {
  // Two accounts with 80 points and 20 h each: 8 points an hour together.
  const two = (burn: number) => choose(seat("a", 20, 20, { burn, live: 4 }), seat("b", 20, 20, { burn, live: 4 }));

  test("fewer as each session burns more, more again when it burns less", () => {
    const sessions = [1.5, 6, 1.5].map((burn) => two(burn).choice.limit!.sessions);
    expect(sessions[0]!).toBeGreaterThan(sessions[1]!);
    expect(sessions[2]).toBe(sessions[0]!);
  });

  // Three accounts sharing 3.1 points an hour; the third is the one the Mac and people also spend.
  const mixed = (macBurn: number) => choose(
    seat("a", 38, 60, { burn: 1, live: 1 }), seat("b", 38, 60, { burn: 1, live: 1 }), seat("shared", 38, 60, { burn: macBurn, live: 1 }),
  );

  test("the Mac's burn on a shared account does not raise the price of a session", () => {
    const { limit } = mixed(4.9).choice;
    expect(limit!.reason).toContain("3.1 punti all'ora");
    expect(limit!.sessions).toBeGreaterThanOrEqual(5);
    expect(limit!.reason).toContain("0.33 a sessione (misurati)");
    expect(limit!.reason).toContain("li spendono già il Mac e le persone");
  });

  test("when the Mac spends the whole pace the limit falls to one", () => {
    expect(mixed(12).choice.limit!.sessions).toBe(1);
  });

  test("an account without cloud sessions takes its burn out of the pace", () => {
    const quiet = choose(seat("a", 38, 60, { burn: 3, live: 3 }), seat("b", 38, 60)).choice.limit!.sessions;
    const busy = choose(seat("a", 38, 60, { burn: 3, live: 3 }), seat("b", 38, 60, { burn: 3 })).choice.limit!.sessions;
    expect(quiet - busy).toBe(3);
  });

  test("with no measure a session is priced at the prudent value, and the number says why", () => {
    const { choice } = choose(seat("a", 20, 20), seat("b", 20, 20));
    expect(choice.limit).toMatchObject({ sessions: 16, live: 0 });
    expect(choice.limit!.reason).toContain("0.5 a sessione (valore prudente)");
  });

  test("at the number a normal card waits with the reason, an urgent one passes", () => {
    const { pace, seats } = choose(seat("a", 90, 20, { burn: 3, live: 2 }), seat("b", 90, 20));
    expect(cloudLaunchAccounts(pace, seats, 2, false, NOW)).toEqual([]);
    expect(cloudHoldReason(pace, seats, NOW)).toContain("il ritmo regge 2 sessioni");
    expect(cloudLaunchAccounts(pace, seats, 4, false, NOW)).toHaveLength(2);
  });

  test("the cloud row shows the lower of the measured seats and the paced ones, with its reason", () => {
    const limit = { sessions: 5, live: 0, reason: "pace" };
    expect(pacedSlots(32, "measured", limit)).toEqual({ slots: 5, reason: "pace" });
    expect(pacedSlots(null, null, limit)).toEqual({ slots: 5, reason: "pace" });
    expect(pacedSlots(0, "quota", limit)).toEqual({ slots: 0, reason: "quota" });
    expect(pacedSlots(32, "measured", null)).toEqual({ slots: 32, reason: "measured" });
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

describe("the pool is weighed by each account's plan", () => {
  const MAX_20X = "default_claude_max_20x";
  const MAX_5X = "default_claude_max_5x";
  const four = (tiers: (string | null)[]) => tiers.map((tier, i) => {
    const part = seat(`acc${i}`, 20, 100);
    return { ...part, seat: { ...part.seat, tier } };
  });

  test("three 20x and one 5x together stay within the pace that lasts to the renewal", () => {
    const { pace, seats, choice } = choose(...four([MAX_20X, MAX_20X, MAX_20X, MAX_5X]));
    // 80 points on each 20x and a quarter of that on the 5x, over 100 hours.
    expect(choice.limit?.sessions).toBe(5);
    expect(choice.limit?.reason).toContain("2.6 punti all'ora");
    // Just started: the burn cannot show them yet.
    const five = seats.map((s, i) => ({ ...s, live: [3, 2, 0, 0][i]!, young: [3, 2, 0, 0][i]! }));
    expect(cloudHoldReason(pace, five, NOW)).toContain("5 sessioni vive");
  });

  test("an unknown plan weighs as a whole account", () => {
    for (const tiers of [[null, null, null, null], ["default_claude_pro", "other", null, MAX_20X]]) {
      expect(choose(...four(tiers)).choice.limit?.sessions).toBe(6);
    }
  });

  test("a 5x account is judged in its own percent, against its share of the pool", () => {
    const big = seat("big", 100, 24);
    const small = seat("small", 0, 72);
    const samples = big.history.map((x, i) => ({ t: x.t, s: { ...x.s, ...small.history[i]!.s }, r: { ...x.r, ...small.history[i]!.r } }));
    const p = cloudPace(samples, NOW, (account) => (account === "small" ? MAX_5X : MAX_20X));
    // The 5x only has to last until the 20x renews at 24 h: its whole week, 100 of its own percent, over 24 h.
    expect(allowed(p).small).toBe(4.2);
  });
});

/** A pace memory on disk for one test; `restart` drops the process side and reads the same file again. */
function withMemory(run: (restart: () => void, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-pace-"));
  const file = join(dir, "pace.json");
  setCloudPaceMemory(file);
  try { run(() => { setCloudPaceMemory(null); setCloudPaceMemory(file); resetCloudPaceCache(); }, dir); }
  finally { setCloudPaceMemory(null); rmSync(dir, { recursive: true }); }
}

describe("what the pace remembers", () => {
  test("with no old session the last measured cost still prices one, also after a restart", () => {
    withMemory((restart) => {
      choose(seat("a", 38, 60, { burn: 1, live: 1 }), seat("b", 38, 60, { burn: 1, live: 1 }));
      restart();
      const { choice } = choose(seat("a", 38, 60), seat("b", 38, 60));
      expect(choice.limit!.reason).toContain("0.33 a sessione (ultimo misurato)");
    });
  });

  test("cloud sessions that ended an hour ago are not the Mac's spending", () => {
    withMemory((_, dir) => {
      const store = createRunStore(join(dir, "runs.json"));
      const startedAt = Date.now() - 3 * HOUR;
      for (const sid of ["s1", "s2"]) store.persist(sid, { taskId: sid, originUrl: "u", branch: "b", account: "a", startedAt });
      store.settle("s1");
      store.forget("s1"); // already counted when it settled
      store.forget("s2");
      const load = createAccountLoad({ now: () => Date.now(), persisted: store.load, runs: new Map() });
      expect(load.of("a").ended).toHaveLength(2);
    });
    const part = seat("a", 38, 60, { burn: 2 });
    const ended = [1, 2].map(() => ({ startedAt: NOW - 3 * HOUR, endedAt: NOW - HOUR }));
    const { choice } = choose({ ...part, seat: { ...part.seat, ended } });
    expect(choice.limit!.reason).not.toContain("Mac");
  });

  // 26/12 15:11. Known: claude3 at 13% and claude4 at 2% of the week, renewal on 31/12 (117 h away),
  // "1 a session, prudent value", "1,5 spent by the Mac and people". The other two accounts are
  // reconstructed so that the accounts may burn 3.2 points an hour, as that answer implies (below 3.5).
  test("the numbers of 26/12 15:11 give at least five sessions", () => {
    const ended = [1, 2].map(() => ({ startedAt: NOW - 4 * HOUR, endedAt: NOW - HOUR }));
    const parts = [seat("claude", 5, 117, { burn: 1.5 }), seat("claude2", 6, 117), seat("claude3", 13, 117, { burn: 1.5 }), seat("claude4", 2, 117, { burn: 1.5 })]
      .map((p) => (p.seat.name === "claude2" ? p : { ...p, seat: { ...p.seat, ended } }));
    expect(choose(...parts).choice.limit!.sessions).toBeGreaterThanOrEqual(5);
  });

  test("quota the current burn would leave unused raises the limit", () => {
    // Six live sessions: the cheapest account prices one at 0.5, 3.1 points an hour are allowed, 0.5 burnt.
    const { choice } = choose(seat("a", 38, 40, { burn: 1.5, live: 1 }), seat("b", 38, 40, { live: 5 }));
    expect(choice.limit!.sessions).toBeGreaterThan(6);
  });
});
