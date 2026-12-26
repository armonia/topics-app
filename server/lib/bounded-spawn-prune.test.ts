/**
 * @covers LOOPLAG-06
 * The prune of the live process groups is bounded per pass and still reaches every entry.
 */
import { describe, expect, it } from "bun:test";
import { PRUNE_BATCH, pruneGroups } from "./bounded-spawn";

describe("pruneGroups", () => {
  it("checks at most one batch per pass and gets to the dead entries behind the live ones", () => {
    // The first 800 are alive, the last 200 are gone.
    const groups = new Set(Array.from({ length: 1000 }, (_, i) => i + 2));
    let checks = 0;
    const exists = (pid: number) => { checks++; return pid < 802; };
    for (let pass = 1; pass <= 5; pass++) {
      checks = 0;
      pruneGroups(groups, exists);
      expect(checks).toBe(PRUNE_BATCH);
    }
    expect(groups.size).toBe(800);
  });
});
