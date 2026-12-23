/**
 * @covers LOOPLAG-06
 * A `ps` that never answers must neither outlive its deadline nor hold the loop.
 */
import { expect, it } from "bun:test";
import { readProcTableText } from "./process-tree";

it("returns within the deadline and the loop never stands still more than 100 ms", async () => {
  let worst = 0;
  let last = performance.now();
  const probe = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last - 10); last = n; }, 10);
  const t0 = performance.now();
  const text = await readProcTableText(["sleep", "30"], 300);
  const took = performance.now() - t0;
  clearInterval(probe);
  expect(text).toBe("");
  expect(took).toBeLessThan(1500);
  expect(worst).toBeLessThan(100);
});
