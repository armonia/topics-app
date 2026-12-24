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
import { reservationForRuntime } from "./dispatch-no-check-exemption";

const REPO: CardPriceBoard = { dispatchUseWorktree: true, reviewChecks: [{ name: "unit", cmd: "bun test" }] };
const NOW = 10_000_000;
const AT = NOW - 60_000;

function prices(o: {
  live?: Record<string, { nowGB: number; peakGB: number; samples?: number }>;
  burst?: Record<string, number | null>;
  peaks?: number[];
  extra?: Partial<Parameters<typeof createCardPrices>[0]>;
} = {}) {
  const tasks: Record<string, CardPriceTask> = { a: { projectId: "repo" }, b: { projectId: "repo" } };
  return createCardPrices({
    peaks: () => o.peaks ?? [],
    isCliRuntime: () => true,
    board: (id) => (id === "repo" ? REPO : null),
    taskOf: (id) => tasks[id],
    liveGB: (id) => { const l = o.live?.[id]; return l ? { samples: 5, ...l } : null; },
    burstGB: (id) => (o.burst && id in o.burst ? o.burst[id]! : null),
    ...o.extra,
  });
}

describe("reservedMemGB with live weights", () => {
  it("reserves the sum of the measured headrooms, not the 4 GB price per card", () => {
    const p = prices({
      live: { a: { nowGB: 0.5, peakGB: 0.6 }, b: { nowGB: 0.55, peakGB: 0.9 } },
      burst: { a: 0.05, b: 0.05 },
    });
    // 0.1 + 0.35: with the fixed price this is 8.
    expect(p.reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(0.45, 6);
  });

  it("a measured local check burst larger than the headroom is the reserve", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: 1.5 } });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(1.5, 6);
  });

  it("an unmeasured local burst reads the median of the recorded check peaks, never under the 4 GB floor", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: null }, peaks: [1, 2, 3] });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(4, 6);
  });

  it("a card of a board with no local check never reads the recorded check peaks: it has no burst to reserve", () => {
    const ci: CardPriceBoard = { dispatchUseWorktree: true, reviewChecks: [{ name: "unit", cmd: "github-ci:unit" }] };
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: null }, peaks: [5, 5, 5], extra: { board: () => ci } });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(reservationForRuntime(true), 6);
  });

  it("a board weight that is not a positive figure is no measure of the unknown burst", () => {
    const bare: CardPriceBoard = { dispatchUseWorktree: true, reviewChecks: [] };
    for (const weight of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: null }, extra: { board: () => bare, measured: () => weight } });
      expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(reservationForRuntime(true), 6);
    }
  });

  it("an unmeasured burst on a board with a measured card weight reserves that weight, not the 4 GB floor", () => {
    const p = prices({
      live: { a: { nowGB: 0.5, peakGB: 0.6 }, b: { nowGB: 0.5, peakGB: 0.6 } },
      burst: { a: null, b: null },
      peaks: [0.2, 0.5, 0.7],
      extra: { measured: () => 0.7 },
    });
    expect(p.reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(1.4, 6);
    expect(p.reservationPerCard([["a", AT], ["b", AT]], NOW).map(([, gb]) => gb)).toEqual([0.7, 0.7]);
  });

  it("a board weight that is NaN, 0, negative or throws is no measure: the burst falls back to the 4 GB floor", () => {
    const lv = { a: { nowGB: 0.5, peakGB: 0.6 } };
    const bad: (() => number | null)[] = [() => Number.NaN, () => 0, () => -1, () => null, () => { throw new Error("no board"); }];
    for (const measured of bad) {
      const p = prices({ live: lv, burst: { a: null }, peaks: [0.2, 0.5, 0.7], extra: { measured } });
      expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(4, 6);
    }
  });

  it("an unknown card (taskOf throws) with an unmeasured burst keeps the standard price", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: null }, extra: { taskOf: () => { throw new Error("gone"); } } });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeGreaterThanOrEqual(4);
  });

  it("a standard card with an 11 GB check in flight on a board measured at 0.7 reserves 11", () => {
    const p = prices({
      live: { a: { nowGB: 0.5, peakGB: 0.6 } },
      burst: { a: null },
      extra: { measured: () => 0.7, ownPeakGB: () => 11 },
    });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(11, 6);
  });

  it("a heavy card keeps the full price whatever the board measured: an 11 GB shard stays held", () => {
    const tasks: Record<string, CardPriceTask> = { a: { projectId: "repo", dispatchWeight: "heavy" } };
    const p = createCardPrices({
      peaks: () => [0.2, 0.5, 0.7], isCliRuntime: () => true, board: () => REPO, taskOf: (id) => tasks[id],
      liveGB: () => ({ nowGB: 0.5, peakGB: 0.6, samples: 5 }), burstGB: () => null,
      measured: () => 0.7, measuredPeaks: () => [11, 11, 11],
    });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeGreaterThanOrEqual(4);
    // A burst measured on this card's own rounds is never overridden by the board's weight.
    const own = createCardPrices({
      peaks: () => [], isCliRuntime: () => true, board: () => REPO, taskOf: (id) => tasks[id],
      liveGB: () => ({ nowGB: 0.5, peakGB: 0.6, samples: 5 }), burstGB: () => 11, measured: () => 0.7,
    });
    expect(own.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(11, 6);
  });

  it("a card never read keeps its price: the conservative answer on the first beat", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: 0.05 } });
    expect(p.reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(0.1 + 4, 6);
  });
});

describe("a live reading is a measure only when it rests on enough readings", () => {
  it("under three readings the card keeps its full price, whatever it shows", () => {
    for (const samples of [1, 2]) {
      const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6, samples } }, burst: { a: 0.05 } });
      expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(4, 6);
    }
    const three = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6, samples: 3 } }, burst: { a: 0.05 } });
    expect(three.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(0.1, 6);
  });

  it("a worktree board with no declared check never reserves zero after the first readings", () => {
    const bare: CardPriceBoard = { dispatchUseWorktree: true, reviewChecks: [] };
    const p = createCardPrices({
      peaks: () => [], isCliRuntime: () => true, board: () => bare, taskOf: () => ({ projectId: "repo" }),
      liveGB: () => ({ nowGB: 0.5, peakGB: 0.5, samples: 1 }), burstGB: () => null,
    });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeGreaterThanOrEqual(4);
    const measured = createCardPrices({
      peaks: () => [], isCliRuntime: () => true, board: () => bare, taskOf: () => ({ projectId: "repo" }),
      liveGB: () => ({ nowGB: 0.5, peakGB: 0.5, samples: 4 }), burstGB: () => null,
    });
    // Measured, no round recorded and no check for the server to launch: the agent alone, never zero.
    expect(measured.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(reservationForRuntime(true), 6);
  });

  it("with no completed round the round in flight is the burst", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: null }, extra: { ownPeakGB: () => 2.5 } });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(2.5, 6);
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

describe("the burst of a card whose local checks were never measured", () => {
  const unmeasured = (peaks: number[]) =>
    prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: null }, peaks }).reservedMemGB([["a", AT]], NOW);

  it("is the median of the usable peaks, sorted, with junk readings dropped", () => {
    // Unsorted on purpose: the middle of the raw list is 4.2, the median of the sorted one 4.8.
    expect(unmeasured([5.5, 4.2, 4.8])).toBeCloseTo(4.8, 6);
    expect(unmeasured([Number.NaN, 0, -1, 5.5, 4.2, 4.8])).toBeCloseTo(4.8, 6);
  });

  it("a burst that is not a finite number is treated as unknown, not as zero", () => {
    const p = prices({ live: { a: { nowGB: 0.5, peakGB: 0.6 } }, burst: { a: Number.NaN }, peaks: [5, 5, 5] });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(5, 6);
  });

  it("with no check peak recorded it falls back to the card's own price", () => {
    expect(unmeasured([])).toBeCloseTo(4, 6);
  });

  it("a card whose task is unknown reads standard", () => {
    const p = createCardPrices({
      peaks: () => [], isCliRuntime: () => true, board: () => REPO,
      taskOf: () => { throw new Error("gone"); },
      liveGB: () => ({ nowGB: 0.5, peakGB: 0.6, samples: 5 }), burstGB: () => null,
    });
    expect(p.reservedMemGB([["x", AT]], NOW)).toBeCloseTo(4, 6);
  });

  it("a measured reading with a zero peak is not a measurement", () => {
    const p = prices({ live: { a: { nowGB: 0, peakGB: 0 } }, burst: { a: 0.05 } });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(4, 6);
  });

  it("a card not read yet is held at its own peak, minus what its tree shows now", () => {
    const own = { ownPeakGB: (id: string) => (id === "a" ? 3 : Number.NaN), observedGB: () => 1 };
    expect(prices({ extra: own }).reservedMemGB([["a", AT]], NOW)).toBeCloseTo(2, 6);
    // A non-finite own peak is ignored: the price applies.
    expect(prices({ extra: own }).reservedMemGB([["b", AT]], NOW)).toBeCloseTo(3, 6);
    // Zero observed or negative: nothing is credited.
    expect(prices({ extra: { ownPeakGB: () => 3, observedGB: () => 0 } }).reservedMemGB([["a", AT]], NOW)).toBeCloseTo(3, 6);
    expect(prices({ extra: { ownPeakGB: () => 3, observedGB: () => Number.NaN } }).reservedMemGB([["a", AT]], NOW)).toBeCloseTo(3, 6);
    expect(prices({ extra: { ownPeakGB: () => 0 } }).reservedMemGB([["a", AT]], NOW)).toBeCloseTo(4, 6);
  });
});

describe("priceFor with measurements", () => {
  it("a board's measured weight wins over the machine percentile, and junk is ignored", () => {
    const peaks = [1, 1, 1, 1];
    expect(prices({ peaks, extra: { measured: () => 0.7, measuredPeaks: () => peaks } }).priceFor("repo", null)).toBe(0.7);
    for (const bad of [0, -1, Number.NaN, null]) {
      expect(prices({ extra: { measured: () => bad } }).priceFor("repo", null)).toBe(4);
    }
    // A heavy card never reads the board's average.
    expect(prices({ extra: { measured: () => 0.7 } }).priceFor("repo", "heavy")).toBe(4);
  });

  it("the machine percentile needs three measurements and interpolates the 90th", () => {
    const at = (list: number[], w?: string) => prices({ extra: { measuredPeaks: () => list } }).priceFor("repo", w);
    expect(at([2, 2])).toBe(4);
    expect(at([5, 6, 7])).toBeCloseTo(6.8, 6);
    expect(at([7, 5, 6, 0, Number.NaN, -3])).toBeCloseTo(6.8, 6);
    expect(at([5, 6, 7, 9, 10])).toBeCloseTo(9.6, 6);
    expect(at([5, 6, 7], "heavy")).toBe(7);
    // Never under the agent's own floor.
    expect(at([0.1, 0.1, 0.1])).toBe(0.42);
  });

  it("with no board in hand the machine's measure beats the list, never under the agent", () => {
    const at = (m: number | null) => prices({ extra: { machineMeasured: () => m } }).priceFor(undefined, null);
    expect(at(1.5)).toBe(1.5);
    expect(at(0.1)).toBe(0.42);
    for (const bad of [null, 0, -1, Number.NaN]) expect(at(bad)).toBe(4);
  });

  it("a throwing dependency degrades to the dearer price instead of throwing", () => {
    const boom = () => { throw new Error("x"); };
    const p = prices({ extra: { board: boom, peaks: boom, measured: boom, measuredPeaks: boom, machineMeasured: boom } });
    expect(p.priceFor("repo", null)).toBe(4);
    expect(p.priceFor(undefined, null)).toBe(4);
  });

  it("a card without a project has no board", () => {
    let asked: string | null = null;
    const p = prices({ extra: { board: (id) => { asked = id; return REPO; } } });
    expect(p.weightFor(undefined, null)).toBe("standard");
    expect(asked).toBeNull();
  });

  it("a finished light round does not hide the peak of the round in flight", () => {
    const p = prices({
      live: { a: { nowGB: 0.5, peakGB: 0.6 } },
      burst: { a: 0.5 },
      extra: { ownPeakGB: () => 6 },
    });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(6, 6);
  });
});
