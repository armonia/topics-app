/**
 * One dispatch pass of the Rust dispatcher (fake store) held to the rows Bun's
 * (real `TaskService` on an in-memory database) left on the same board.
 */
import { describe, expect, test } from "bun:test";
import type { Driver } from "../driver";
import { cases } from "./cases";

interface Card { id: string; priority?: number; status?: string; dispatchAttempts?: number; dispatchWeight?: string; blockedByTaskId?: string; dispatchDeferredUntil?: string }
interface Scenario {
  name: string;
  cards: Card[];
  cap?: number;
  settings?: { dispatchPaused?: boolean; autoDispatch?: boolean };
  machine?: { floor?: Record<string, unknown>; ownLoad?: { coreUnits: number; cores: number }; checksRunning?: number; unresolved?: boolean; capacity?: Record<string, unknown> };
  draining?: string;
  ticks?: number;
}

const card = (id: string, extra: Partial<Card> = {}): Card => ({ id, ...extra });
const memory = { reason: "Memoria quasi finita: 2 GB", kind: "memory", memoryFirstCardExempt: false };

const SCENARIOS: Scenario[] = [
  { name: "every card starts", cards: [card("a"), card("b"), card("c")] },
  { name: "full cap", cards: [card("a"), card("b"), card("c"), card("d")], cap: 2, ticks: 3 },
  { name: "full cap with the probe's words", cards: [card("a"), card("b")], cap: 1, machine: { capacity: { load1: 1, cores: 8, reason: "8 core" } } },
  { name: "priority decides", cards: [card("a"), card("b", { priority: 4 })], cap: 1 },
  { name: "check runs take slots", cards: [card("a"), card("b")], cap: 2, machine: { checksRunning: 1 } },
  { name: "floor hold, said once", cards: [card("a"), card("b")], machine: { floor: memory }, ticks: 3 },
  { name: "disk hold, said once", cards: [card("a")], machine: { floor: { reason: "Disco quasi pieno: 3 GB", kind: "disk", memoryFirstCardExempt: false } }, ticks: 3 },
  { name: "first seat exemption", cards: [card("a"), card("b")], machine: { floor: { reason: null, kind: null, memoryFirstCardExempt: true } }, ticks: 2 },
  { name: "heavy waits for the load", cards: [card("a", { dispatchWeight: "heavy", priority: 4 }), card("b")], machine: { ownLoad: { coreUnits: 7, cores: 8 } }, ticks: 2 },
  { name: "heavy takes the machine", cards: [card("a", { dispatchWeight: "heavy", priority: 4 }), card("b")], ticks: 2 },
  { name: "board paused", cards: [card("a")], settings: { dispatchPaused: true } },
  { name: "auto dispatch off", cards: [card("a")], settings: { autoDispatch: false } },
  { name: "draining", cards: [card("a")], draining: "land" },
  { name: "deferred and blocked wait", cards: [card("a", { dispatchDeferredUntil: "2999-01-01T00:00:00.000Z" }), card("x", { status: "backlog" }), card("b", { blockedByTaskId: "x" })] },
  { name: "spent attempts", cards: [card("a", { dispatchAttempts: 2 }), card("b", { dispatchAttempts: 2 })], ticks: 3 },
  { name: "project without a folder", cards: [card("a"), card("b")], machine: { unresolved: true } },
];

export function queueClaimCases(driver: Driver): void {
  describe("queue and claim", () => {
    for (const scenario of SCENARIOS) {
      test(scenario.name, async () => {
        const rust = await driver.call("queue_claim.run", {
          cards: scenario.cards.map(({ id, ...extra }) => ({ id, extra })),
          globalCap: { auto: false, max: scenario.cap ?? 10 },
          settings: { dispatchUseWorktree: false, dispatchRetryCap: 2, ...scenario.settings },
          machine: scenario.machine ?? {},
          draining: scenario.draining,
          ticks: scenario.ticks,
        });
        expect(rust).toEqual(cases.take(`queue: ${scenario.name}`));
      });
    }
  });
}
