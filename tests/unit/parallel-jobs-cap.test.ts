/**
 * @covers GATE-05
 * PARALLEL_JOBS caps how many pieces scripts/parallel.ts runs at once.
 */
import { expect, test } from "bun:test";
import { resolveJobs, runAll } from "../../scripts/parallel.ts";

test("PARALLEL_JOBS caps the jobs, flag wins, invalid is ignored", () => {
  expect(resolveJobs(undefined, "2", 16)).toBe(2);
  expect(resolveJobs(undefined, "99", 4)).toBe(4);
  expect(resolveJobs(undefined, undefined, 16)).toBe(16);
  expect(resolveJobs(undefined, "abc", 8)).toBe(8);
  expect(resolveJobs(undefined, "0", 8)).toBe(8);
  expect(resolveJobs(5, "2", 16)).toBe(5);
});

test("runAll never runs more than the cap at once", async () => {
  const cmd = `bun -e "const f=require('fs');const d=process.env.D;f.writeFileSync(d+'/'+process.pid,'');const n=f.readdirSync(d).length;f.appendFileSync(d+'/max',n+'\\\\n');await Bun.sleep(300);f.unlinkSync(d+'/'+process.pid)"`;
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const d = mkdtempSync("/tmp/par-");
  process.env.D = d;
  try {
    await runAll(Array(5).fill(cmd), resolveJobs(undefined, "2", 16));
    const peak = Math.max(...readFileSync(d + "/max", "utf8").trim().split("\n").map((x) => Number(x) - 1));
    expect(peak).toBeLessThanOrEqual(2);
  } finally {
    rmSync(d, { recursive: true });
  }
});
