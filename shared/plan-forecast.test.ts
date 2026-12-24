/**
 * @covers KANBAN-PLAN-FORECAST-01
 */
import { describe, expect, test } from "bun:test";
import { PACE_BLOCK_MS, blocksAt90, enoughForFirstEta, eta90Of } from "./plan-forecast";

describe("blocksAt90", () => {
  test("a steady pace gives the plain division", () => {
    expect(blocksAt90(new Array(24).fill(2), 10)).toBe(5);
  });
  test("idle blocks push the 90% date past the mean one", () => {
    // Half the blocks close one card: the mean says 2 blocks for 1 card, 90% needs 4 (1 - 0.5^4 = 0.9375).
    const half = [...new Array(12).fill(0), ...new Array(12).fill(1)];
    expect(blocksAt90(half, 1)).toBe(4);
  });
  test("nothing left, nothing closed, or past the horizon", () => {
    expect(blocksAt90([1], 0)).toBe(0);
    expect(blocksAt90([0, 0], 3)).toBeNull();
    expect(blocksAt90([...new Array(23).fill(0), 1], 500)).toBeNull();
  });
});

describe("eta90Of", () => {
  test("only closures of the last four days set the pace", () => {
    const now = 10 * 86_400_000;
    expect(eta90Of([now - 5 * 86_400_000], 3, now)).toBeNull();
    const everyBlock = Array.from({ length: 24 }, (_, i) => now - i * PACE_BLOCK_MS - 1);
    expect(eta90Of(everyBlock, 3, now)).toBe(now + 3 * PACE_BLOCK_MS);
  });
});

describe("enoughForFirstEta", () => {
  const now = 10 * 86_400_000;
  const closed = (n: number) => new Array<number>(n).fill(now - 30 * 3_600_000);
  test("many closures within a few hours are not yet a history", () => {
    const burst = new Array<number>(23).fill(now - 5 * 3_600_000);
    expect(enoughForFirstEta(burst, 40, now)).toBe(false);
    expect(enoughForFirstEta([...burst, now - 24 * 3_600_000], 40, now)).toBe(true);
  });
  test("ten closures, or as many as are open and at least three", () => {
    expect(enoughForFirstEta(closed(3), 40, now)).toBe(false);
    expect(enoughForFirstEta(closed(9), 40, now)).toBe(false);
    expect(enoughForFirstEta(closed(10), 40, now)).toBe(true);
    expect(enoughForFirstEta(closed(2), 1, now)).toBe(false);
    expect(enoughForFirstEta(closed(3), 2, now)).toBe(true);
    expect(enoughForFirstEta(new Array<number>(20).fill(now - 5 * 86_400_000), 2, now)).toBe(false);
  });
});
