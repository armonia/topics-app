/**
 * The bundle-time fix of react-virtuoso's upward scroll compensation
 * (`client/virtuosoLastRowGrowth.ts`): it must find the code it rewrites in
 * the INSTALLED version, exactly once, and the rewritten scan must leave the
 * last row's own growth out while still compensating rows above.
 *
 * @covers CHAT-01
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { lastRowGrowth, patchVirtuosoUpwardFix } from "../../client/virtuosoLastRowGrowth";

const req = createRequire(resolve(import.meta.dir, "../../client/package.json"));
const virtuoso = readFileSync(resolve(req.resolve("react-virtuoso"), "../index.mjs"), "utf8");

const row = (originalIndex: number, size: number) => ({ originalIndex, size });

describe("virtuoso last row growth", () => {
  it("rewrites the installed react-virtuoso exactly once", () => {
    const out = patchVirtuosoUpwardFix(virtuoso);
    expect(out.match(/lastRowGrowthOutOfUpwardFix\(/g)?.length).toBe(2); // the call and the definition
    expect(out).toContain("Upward scrolling compensation");
  });

  it("fails loudly when the code it expects is gone", () => {
    expect(() => patchVirtuosoUpwardFix("export const nothing = 1;")).toThrow(/found it 0 times/);
  });

  it("takes out the last row's growth when it is rendered before and after", () => {
    expect(lastRowGrowth([row(8, 100), row(9, 200)], [row(8, 100), row(9, 228)], 10)).toBe(28);
  });

  it("leaves the change in when the last rendered row is not the list's last", () => {
    // Rows above re-measuring while the reader scrolls up: still compensated.
    expect(lastRowGrowth([row(4, 100), row(5, 200)], [row(4, 130), row(5, 200)], 10)).toBe(0);
    // The list's last row mounting or unmounting is not a growth.
    expect(lastRowGrowth([row(8, 100), row(9, 200)], [row(7, 90), row(8, 100)], 10)).toBe(0);
  });

  it("computes the scan's amount without the streamed growth", () => {
    // Pull the rewritten scan out and run it on the case of the report: the
    // last row grew by 28 px, nothing else moved, the reader scrolls up.
    const out = patchVirtuosoUpwardFix(virtuoso);
    const helper = out.slice(out.lastIndexOf("function lastRowGrowthOutOfUpwardFix"));
    const scan = /(\(\[, \w+, \w+, \w+\], \[\{ bottom:[\s\S]*?\];\n\s*\})/.exec(out)![1]!;
    const run = new Function(`${helper}\nreturn ${scan};`)() as (
      acc: unknown[],
      next: [{ bottom: number; items: { originalIndex: number; size: number }[]; offsetBottom: number; totalCount: number }, number],
    ) => [number];
    const before = [row(8, 100), row(9, 200)];
    const prev = [0, before, 10, 5000];
    expect(run(prev, [{ bottom: 4028, items: [row(8, 100), row(9, 228)], offsetBottom: 1000, totalCount: 10 }, 0])[0]).toBe(0);
    expect(run(prev, [{ bottom: 4030, items: [row(8, 102), row(9, 228)], offsetBottom: 1000, totalCount: 10 }, 0])[0]).toBe(2);
  });
});
