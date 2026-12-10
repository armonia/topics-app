/**
 * The tip of main is judged in full, a commit a burst left behind is superseded,
 * and the verdict of the tip reaches every commit it superseded, also through a
 * tip that was itself superseded before its run started.
 *
 * @covers GATE-22
 */
import { describe, expect, it } from "bun:test";
import { inheritTargets, isSkipCi, measuredTip, supersededBy, type Commit } from "./ci-supersede.ts";

const sha = (n: number) => String(n).padStart(40, "0");
/** First-parent chain, tip first: commit n has parent n-1. */
const chain = (n: number, skipCi: number[] = []): Commit[] =>
  Array.from({ length: n }, (_, i) => {
    const k = n - i;
    return { sha: sha(k), message: skipCi.includes(k) ? "chore: shard durations [skip ci]" : `feat: ${k}`, parent: k > 1 ? sha(k - 1) : null };
  });

describe("which commit is the tip CI must judge", () => {
  it("skips the [skip ci] commits on top, like auto-bump", () => {
    expect(isSkipCi("x [skip ci]")).toBe(true);
    expect(isSkipCi("x [CI SKIP]")).toBe(true);
    expect(isSkipCi("feat: skip ci later")).toBe(false);
    expect(measuredTip(chain(5, [5, 4]))).toBe(sha(3));
  });

  it("the tip is never superseded, an older commit is", () => {
    const c = chain(5);
    expect(supersededBy(sha(5), c)).toBeNull();
    expect(supersededBy(sha(3), c)).toBe(sha(5));
  });

  it("a commit with only [skip ci] commits above it is the tip, and runs in full", () => {
    expect(supersededBy(sha(3), chain(5, [5, 4]))).toBeNull();
  });

  it("a commit that is not on main (force push) is not superseded: full run", () => {
    expect(supersededBy("f".repeat(40), chain(5))).toBeNull();
  });
});

describe("who inherits the verdict of a full run", () => {
  it("every commit the run's SHA superseded, and nothing else", () => {
    const marks: Record<string, string> = { [sha(4)]: sha(5), [sha(3)]: sha(5) };
    expect(inheritTargets(sha(5), chain(6), (s) => marks[s] ?? null)).toEqual([sha(4), sha(3)]);
  });

  it("flows through a tip that was itself superseded before its run started", () => {
    // 2 and 3 were superseded by 4, then 4 was superseded by 6 before it ran.
    const marks: Record<string, string> = { [sha(4)]: sha(6), [sha(3)]: sha(4), [sha(2)]: sha(4) };
    expect(inheritTargets(sha(6), chain(6), (s) => marks[s] ?? null)).toEqual([sha(4), sha(3), sha(2)]);
  });

  it("does not stop at a commit judged by its own full run in between", () => {
    // 5 started first and ran in full; 3 started late, when 6 was already the tip.
    const marks: Record<string, string> = { [sha(3)]: sha(6) };
    expect(inheritTargets(sha(6), chain(6), (s) => marks[s] ?? null)).toEqual([sha(3)]);
  });

  it("never takes a commit superseded by somebody else", () => {
    const marks: Record<string, string> = { [sha(3)]: sha(7) };
    expect(inheritTargets(sha(6), chain(7), (s) => marks[s] ?? null)).toEqual([]);
  });
});
