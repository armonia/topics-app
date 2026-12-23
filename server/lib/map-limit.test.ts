/**
 * @covers LAND-03
 */
import { describe, expect, test } from "bun:test";
import { mapLimit } from "./map-limit";

describe("mapLimit (card 85900bf0)", () => {
  test("never runs more than the limit at once and keeps input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit(Array.from({ length: 30 }, (_, i) => i), 4, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return n * 2;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(out).toEqual(Array.from({ length: 30 }, (_, i) => i * 2));
  });

  test("an empty list answers an empty list", async () => {
    expect(await mapLimit([], 4, async (n: number) => n)).toEqual([]);
  });
});
