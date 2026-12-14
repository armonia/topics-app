/**
 * @covers GATE-35
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { name?: string; uses?: string; "timeout-minutes"?: number };
type Job = { "timeout-minutes"?: number; "runs-on"?: string; strategy?: unknown; steps?: Step[] };
const TEXT = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): { jobs: Record<string, Job> } } }).YAML.parse(t);

// A GitHub job timeout also counts the wait for a runner: process-groups (macos-latest) waited
// 15 min for one and was cancelled, dropping merge group 49291379970 (14/12).
describe("a macOS job tolerates the runner queue, and a hung test still fails fast", () => {
  const jobs = parse(TEXT).jobs;
  const macos = Object.entries(jobs).filter(([, j]) => /macos/.test(JSON.stringify([j["runs-on"], j.strategy])));
  it("the macOS jobs are found", () => expect(macos.map(([n]) => n)).toContain("process-groups"));
  for (const [name, job] of macos) {
    it(`${name}: job timeout of 30 min or more`, () => expect(job["timeout-minutes"] ?? 360).toBeGreaterThanOrEqual(30));
  }
  it("process-groups: every step has its own ceiling of 5 min or less", () => {
    const steps = jobs["process-groups"].steps ?? [];
    expect(steps.length).toBeGreaterThan(0);
    for (const s of steps) expect([s.name ?? s.uses, s["timeout-minutes"]]).toEqual([s.name ?? s.uses, expect.any(Number)]);
    for (const s of steps) expect(s["timeout-minutes"]!).toBeLessThanOrEqual(5);
  });
});
