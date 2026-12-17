/**
 * A CARD WHOSE SESSION WAS READ RESERVES ITS MEASURED HEADROOM, NOT A PRICE.
 *
 * The reserve of the turns in flight used to be the board's price (4 GB with an
 * empty list) minus what the card's check tree showed. A card read by the live
 * sampler (`card-live-weight.ts`) reserves max(peak - now, local check burst):
 * what it holds now is already out of the kernel's available memory.
 *
 * @covers MACHINE-41
 */
import { describe, it, expect } from "bun:test";
import { createCardPrices, type CardPriceBoard, type CardPriceTask } from "./dispatch-card-price";

const REPO: CardPriceBoard = { dispatchUseWorktree: true, reviewChecks: [{ name: "unit", cmd: "bun test" }] };
const NOW = 10_000_000;
const AT = NOW - 60_000;

function prices(o: {
  live?: Record<string, { nowGB: number; peakGB: number }>;
  burst?: Record<string, number | null>;
  peaks?: number[];
} = {}) {
  const tasks: Record<string, CardPriceTask> = { a: { projectId: "repo" }, b: { projectId: "repo" } };
  return createCardPrices({
    peaks: () => o.peaks ?? [],
    isCliRuntime: () => true,
    board: (id) => (id === "repo" ? REPO : null),
    taskOf: (id) => tasks[id],
    liveGB: (id) => o.live?.[id] ?? null,
    burstGB: (id) => (o.burst && id in o.burst ? o.burst[id]! : null),
  });
}

describe("reservedMemGB with live weights", () => {
  it("reserves the sum of the measured headrooms, not the 4 GB price per card", () => {
    const p = prices({
      live: { a: { nowGB: 0.5, peakGB: 0.6 }, b: { nowGB: 0.55, peakGB: 0.9 } },
      burst: { a: 0, b: 0 },
    });
    // 0.1 + 0.35: with the fixed price this is 8.
    expect(p.reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(0.45, 6);
  });

  it("a measured local check burst larger than the headroom is the reserve", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: 1.5 } });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(1.5, 6);
  });

  it("an unmeasured local burst reads the median of the recorded check peaks, a measure", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: null }, peaks: [1, 2, 3] });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(2, 6);
  });

  it("a card never read keeps its price: the conservative answer on the first beat", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: 0 } });
    expect(p.reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(0.1 + 4, 6);
  });
});

describe("the per-board meter votes the session's live peak", () => {
  it("a CLI card the server tree cannot see votes its own measured peak", async () => {
    const { createCardWeightMeter } = await import("./dispatch-card-weight");
    const live: Record<string, number> = { t1: 0.7, t2: 0.7, t3: 0.7 };
    const meter = createCardWeightMeter({ now: () => NOW, livePeakGB: (id) => live[id] ?? null });
    meter.sample(1, []);
    for (const id of ["t1", "t2", "t3"]) {
      meter.sample(1.05, [{ taskId: id, projectId: "repo" }]);
      meter.finish(id);
    }
    // The tree saw 0.05 GB per card (floored at 0.4); the sessions peaked at 0.7.
    expect(meter.measuredGB("repo")).toBeCloseTo(0.7, 6);
  });
});
