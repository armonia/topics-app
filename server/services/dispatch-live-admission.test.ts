/**
 * THE RESERVE OF A CARD IN FLIGHT IS ITS MEASURED GROWTH, NOT A PRICE.
 *
 * With a live reading (`server/lib/card-live-weight.ts`) the admission charges
 * each card the growth still possible: the expected peak (its own observed
 * peak, or its board's measured weight when higher) minus what its processes
 * hold now, which the kernel's available memory already excludes. The sum over
 * the cards in flight is what the floor line adds.
 *
 * MUTATION BAR: replace `liveReserveGB` with any fixed price and the first case
 * goes red, since two cards with different readings would reserve the same.
 *
 * @covers KANBAN-159
 */
import { describe, it, expect } from "bun:test";
import { createCardPrices, type CardPriceBoard, type CardPriceTask } from "./dispatch-card-price";

const STANDARD: CardPriceBoard = { dispatchUseWorktree: true, reviewChecks: [{ name: "unit", cmd: "bun test" }] };

function prices(opts: {
  live: Record<string, { memGB: number; peakMemGB: number }>;
  measured?: Record<string, number>;
  tasks: Record<string, CardPriceTask>;
}) {
  return createCardPrices({
    peaks: () => [4],
    isCliRuntime: () => false,
    board: () => STANDARD,
    taskOf: (id) => opts.tasks[id],
    measured: (projectId) => opts.measured?.[projectId] ?? null,
    live: (id) => opts.live[id] ?? null,
    // A stale check-tree reading must not be subtracted a second time.
    observedGB: () => 3,
  });
}

describe("the reserve of the cards in flight is the sum of their measured growth", () => {
  it("each card reserves its expected peak minus what it holds now, and the reserve is their sum", () => {
    const p = prices({
      tasks: { a: { projectId: "b1" }, b: { projectId: "b1" }, c: { projectId: "b2" } },
      measured: { b1: 0.8, b2: 2.5 },
      live: {
        a: { memGB: 0.3, peakMemGB: 1.5 }, // own peak above the board: 1.5 - 0.3 = 1.2
        b: { memGB: 1.0, peakMemGB: 1.0 }, // at its peak, board lower: 0
        c: { memGB: 0.5, peakMemGB: 0.6 }, // board measured higher than its own peak: 2.5 - 0.5 = 2.0
      },
    });
    expect(p.liveReserveGB("a", { projectId: "b1" })).toBeCloseTo(1.2, 9);
    expect(p.liveReserveGB("b", { projectId: "b1" })).toBeCloseTo(0, 9);
    expect(p.liveReserveGB("c", { projectId: "b2" })).toBeCloseTo(2.0, 9);
    expect(p.reservedMemGB([["a", 0], ["b", 0], ["c", 0]], 1)).toBeCloseTo(3.2, 9);
  });

  it("the reserve follows the readings: the same cards weigh differently a minute later", () => {
    const live: Record<string, { memGB: number; peakMemGB: number }> = { a: { memGB: 0.3, peakMemGB: 1.5 } };
    const p = prices({ tasks: { a: { projectId: "b1" } }, measured: { b1: 0.8 }, live });
    const before = p.reservedMemGB([["a", 0]], 1);
    live.a = { memGB: 1.4, peakMemGB: 1.5 };
    const after = p.reservedMemGB([["a", 0]], 1);
    expect(before).toBeCloseTo(1.2, 9);
    expect(after).toBeCloseTo(0.1, 9);
  });

  it("a board with no measured card yet expects its price until its first cards are weighed", () => {
    const p = prices({ tasks: { a: { projectId: "new" } }, live: { a: { memGB: 0.5, peakMemGB: 0.5 } } });
    expect(p.liveReserveGB("a", { projectId: "new" })).toBeCloseTo(4 - 0.5, 9);
  });

  it("a card with no reading keeps the priced path, minus its own check tree", () => {
    const p = prices({ tasks: { a: { projectId: "b1" } }, measured: { b1: 0.8 }, live: {} });
    expect(p.liveReserveGB("a", { projectId: "b1" })).toBeNull();
    expect(p.reservedMemGB([["a", 0]], 1)).toBeCloseTo(0, 9); // 0.8 measured - 3 seen, floored at 0
  });
});
