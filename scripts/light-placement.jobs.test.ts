/**
 * JOBS_PER_RUN in scripts/light-placement.sh is the number of jobs one placement decision sends to its label (the
 * hosted cap of 40 is per job). It is a constant, so this test recounts ci.yml with a real YAML parser (Bun.YAML) and
 * goes red when the constant is stale, or when a job that reads light-placement has a shape that cannot be counted
 * statically (include/exclude, fromJSON, a reusable workflow): then update the constant by hand or simplify the job.
 * Why a test and not a runtime parser: three verifiers in a row (12/12) found shapes a hand-made awk undercounted.
 *
 * @covers GATE-25, GATE-30, GATE-38
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

/** Jobs a push/merge_group run can place on the light-placement label. Throws on anything not countable. */
export function countLightJobs(yamlText: string): number {
  const wf = Bun.YAML.parse(yamlText) as { jobs?: Record<string, Record<string, unknown>> };
  const stuck = (job: string, why: string) =>
    new Error(`ci.yml job '${job}': ${why}. Count its jobs by hand into JOBS_PER_RUN (scripts/light-placement.sh) and teach this test, or simplify the job.`);
  let total = 0;
  for (const [name, job] of Object.entries(wf.jobs ?? {})) {
    if (name === "light-placement") continue;
    // Any form: needs (string or list), needs.light-placement / needs['light-placement'] in runs-on, env, with, if...
    if (!JSON.stringify(job).includes("light-placement")) continue;
    if ("uses" in job) throw stuck(name, "reusable workflow (`uses:`), its inner jobs are not visible here");
    const runsOn = job["runs-on"];
    const osGuarded = typeof runsOn === "string" && /matrix\.os\s*==/.test(runsOn);
    const strategy = job.strategy as { matrix?: unknown } | undefined;
    const matrix = strategy?.matrix;
    if (matrix === undefined) { total += 1; continue; }
    if (typeof matrix !== "object" || matrix === null || Array.isArray(matrix)) throw stuck(name, "matrix is not a static map");
    let width = 1;
    for (const [key, value] of Object.entries(matrix)) {
      if (key === "include" || key === "exclude") throw stuck(name, `matrix uses \`${key}:\``);
      // Only the leg whose os the runs-on guard names lands on the label, whatever the os list is.
      if (key === "os" && osGuarded) continue;
      if (!Array.isArray(value)) throw stuck(name, `matrix dimension '${key}' is not a static list`);
      width *= value.length;
    }
    total += width;
  }
  return total;
}

function constant(): number {
  const m = readFileSync(join(root, "scripts/light-placement.sh"), "utf8").match(/^JOBS_PER_RUN=\$\{JOBS_PER_RUN:-(\d+)\}$/m);
  if (!m) throw new Error("JOBS_PER_RUN=${JOBS_PER_RUN:-N} not found in scripts/light-placement.sh");
  return Number(m[1]);
}

describe("JOBS_PER_RUN matches ci.yml", () => {
  test("the constant equals the jobs ci.yml places on the light label", () => {
    const counted = countLightJobs(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
    expect(counted, `ci.yml places ${counted} jobs on the light label: set JOBS_PER_RUN in scripts/light-placement.sh`).toBe(constant());
  });
});

describe("countLightJobs", () => {
  const job = (body: string) => `jobs:\n  light-placement:\n    runs-on: x\n${body}`;
  test("plain needs, list needs, bracket form, env and with all count", () => {
    expect(countLightJobs(job(`  a:\n    needs: light-placement\n    runs-on: x\n  b:\n    needs: [changes, light-placement]\n    runs-on: x\n  c:\n    runs-on: \${{ needs['light-placement'].outputs.label }}\n  d:\n    runs-on: x\n    env:\n      L: \${{ needs.light-placement.outputs.label }}\n  hosted:\n    runs-on: ubuntu-24.04\n`))).toBe(4);
  });
  test("matrix dimensions multiply, the os-guarded leg is 1 even with fromJSON", () => {
    expect(countLightJobs(job(`  m:\n    needs: light-placement\n    strategy:\n      matrix:\n        shard: [0, 1, 2]\n        node: [20, 22]\n    runs-on: x\n  g:\n    needs: light-placement\n    strategy:\n      matrix:\n        os: \${{ fromJSON('["ubuntu-latest","macos-latest"]') }}\n    runs-on: \${{ (matrix.os == 'ubuntu-latest' && needs.light-placement.outputs.label) || matrix.os }}\n`))).toBe(7);
  });
  test("bracket form inside a matrix of 4 counts 4", () => {
    expect(countLightJobs(job(`  l:\n    strategy:\n      matrix:\n        shard: [0, 1, 2, 3]\n    runs-on: \${{ needs['light-placement'].outputs.label || 'ubuntu-24.04' }}\n`))).toBe(4);
  });
  for (const [what, body] of [
    ["include", `    strategy:\n      matrix:\n        shard: [0]\n        include:\n          - shard: 1\n    runs-on: x\n`],
    ["exclude", `    strategy:\n      matrix:\n        a: [0, 1]\n        exclude:\n          - a: 1\n    runs-on: x\n`],
    ["whole fromJSON", `    strategy:\n      matrix: \${{ fromJSON(needs.x.outputs.m) }}\n    runs-on: x\n`],
    ["dimension fromJSON", `    strategy:\n      matrix:\n        shard: \${{ fromJSON(needs.x.outputs.m) }}\n    runs-on: x\n`],
    ["unguarded os expression", `    strategy:\n      matrix:\n        os: \${{ fromJSON(needs.x.outputs.m) }}\n    runs-on: x\n`],
  ] as const) {
    test(`${what} on a light job fails`, () => {
      expect(() => countLightJobs(job(`  j:\n    needs: light-placement\n${body}`))).toThrow(/by hand/);
    });
  }
  test("a reusable workflow fed the label fails", () => {
    expect(() => countLightJobs(job(`  r:\n    needs: light-placement\n    uses: ./.github/workflows/x.yml\n    with:\n      label: \${{ needs.light-placement.outputs.label }}\n`))).toThrow(/by hand/);
  });
});

describe("the governed node runners serve the light pool (GATE-38)", () => {
  test("runners 1..N register with permanent-light and a booking lifts it", () => {
    const runners = readFileSync(join(root, "deploy/permanent-node/ci-runners.sh"), "utf8");
    expect(runners).toContain('[ "$i" -le "$N_GOVERNED_LIGHT" ] && l=$l,permanent-light ;;');
    expect(runners).toContain("N_GOVERNED_LIGHT=\${N_GOVERNED_LIGHT:-2}");
    const reserve = readFileSync(join(root, "scripts/ci-permanent-reserve.sh"), "utf8");
    expect(reserve).toContain('HELD_LABELS=${HELD_LABELS:-"permanent-overflow permanent-light"}');
  });
});
