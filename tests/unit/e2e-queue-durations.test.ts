/**
 * The plan of the queue shards uses the times of the queue, not only the nightly's.
 *
 * @covers GATE-46
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDurations, planShards } from "../../scripts/e2e-plan-shards";
import { collect, mergeDurations } from "../../scripts/e2e-record-durations";

const dir = mkdtempSync(join(tmpdir(), "queue-durations-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, body: unknown) => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  return p;
};
const nightly = file("nightly.json", { "a.spec.ts": 1548, "b.spec.ts": 100, "c.spec.ts": 100 });
const queue = file("queue.json", { "a.spec.ts": 397 });

describe("durations of the queue", () => {
  it("the queue tier takes the queue's time, and keeps the nightly's for a file never seen there", () => {
    expect(loadDurations("pr", nightly, queue)).toEqual({ "a.spec.ts": 397, "b.spec.ts": 100, "c.spec.ts": 100 });
  });

  it("the nightly keeps its own times", () => expect(loadDurations("", nightly, queue)["a.spec.ts"]).toBe(1548));

  it("no queue file, or a broken one: the nightly's, as before", () => {
    expect(loadDurations("pr", nightly, join(dir, "absent.json"))["a.spec.ts"]).toBe(1548);
    expect(loadDurations("pr", nightly, file("broken.json", "{"))["a.spec.ts"]).toBe(1548);
  });

  it("an overweighted file no longer holds a piece alone", () => {
    const files = ["a.spec.ts", ...Array.from({ length: 12 }, (_, i) => `f${i}.spec.ts`)];
    const rest: Record<string, number> = Object.fromEntries(files.slice(1).map((f) => [f, 100]));
    const real: Record<string, number> = { ...rest, "a.spec.ts": 200 };
    const slowest = (w: Record<string, number>) => Math.max(...planShards(files, w, 2).map((b) => b.files.reduce((s, f) => s + real[f]!, 0)));
    expect(slowest({ ...rest, "a.spec.ts": 1500 })).toBe(1200);
    expect(slowest(real)).toBe(700);
  });

  it("a test declared in a helper counts for the spec that runs it, and a retry is time too", () => {
    const into = new Map<string, number>();
    collect({ suites: [{ file: "a.spec.ts", suites: [{ file: "helpers/x.ts", specs: [{ file: "helpers/x.ts", tests: [{ results: [{ duration: 1000 }, { duration: 500 }] }] }] }] }] }, into);
    expect([...into]).toEqual([["a.spec.ts", 1500]]);
  });

  it("--smooth moves halfway; without it the new time replaces the old one", () => {
    const now = new Map([["a.spec.ts", 200_000], ["n.spec.ts", 30_000]]);
    expect(mergeDurations({ "a.spec.ts": 100, "z.spec.ts": 5 }, now, true)).toEqual({ "a.spec.ts": 150, "n.spec.ts": 30, "z.spec.ts": 5 });
    expect(mergeDurations({ "a.spec.ts": 100 }, now, false)["a.spec.ts"]).toBe(200);
  });

  it("the command writes where --out says", () => {
    const report = file("report-1.json", { suites: [{ file: "a.spec.ts", specs: [{ tests: [{ results: [{ duration: 2000 }] }] }] }] });
    const out = join(dir, "out.json");
    const run = Bun.spawnSync([process.execPath, "scripts/e2e-record-durations.ts", "--out", out, "--smooth", report], { cwd: join(import.meta.dir, "../..") });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ "a.spec.ts": 2 });
  });
});
