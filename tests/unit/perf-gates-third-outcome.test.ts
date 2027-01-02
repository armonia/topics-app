/**
 * "I DID NOT MEASURE" IS A THIRD OUTCOME, and it must survive in the shape of
 * the files, not in someone's memory.
 *
 * WHY THIS TEST EXISTS. On 2026-08-27 the job `check` was red in 3 of the 7
 * finished runs GitHub still kept, for three DIFFERENT reasons, and only one of
 * them was a performance budget: run 33027396174 died on "Click-to-ink budget"
 * with no ink number anywhere in the log. The bench had not measured, and the
 * gate had no way to say so: it either passed or accused. A gate that goes
 * non-zero for a reason nobody can act on is the gate somebody comments out
 * within a month.
 *
 * TWO HALVES, and neither is worth anything alone:
 *  · the SCRIPT has to be able to answer 2 ("no number, no verdict");
 *  · the CI STEP has to turn that 2 into an annotated warning, not into a
 *    silent green. A `|| test $? -eq 2` is a green identical to the green of a
 *    measurement that went well, which is how a real regression lived behind a
 *    tick on 2026-08-21.
 *
 * Text scan and not a YAML parse, on purpose: the repo has no YAML dependency,
 * the neighbouring CI tests read the file exactly this way, and the shape being
 * asserted is the shape a person sees when editing it.
 *
 * The step is then RUN, not only read. Three regexes found in a body do not say
 * what the body DOES with an exit code: an `exit "$rc"` sitting before the `if`
 * instead of after it matches every one of them, and swallows the annotation
 * whole. So the `run:` block is extracted, the gate line inside it is replaced
 * by a stub returning a chosen code, and bash decides. Same move as the script
 * half in `check-ink-exit-codes.test.ts`, applied to the other file.
 * @covers GATE-04
 */
import { describe, it, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dir, "../..");
const CI = join(ROOT, ".github/workflows/ci.yml");
const SPEC = join(ROOT, "performance/spec.md");

/**
 * The three TIME budgets that still run in CI: they measure a machine, so they
 * can fail to measure. `check:scroll-fluidity` and `check:drag` are NOT here on
 * purpose: their baselines were recorded at 120 Hz and the runner paints at
 * 60 Hz, so in 8 runs out of 8 they abstained and no verdict came out of them
 * for ~69 days. A gate that always abstains is worse than no gate, so they left
 * the workflow and run by hand on a screen of 120 Hz or more.
 */
const ABSTAINING_GATES = ["check:route-latency", "check:ink", "check:growth"] as const;

/** The step of the `gates` job (or `gates-2` for the growth budget) that runs this script, body included. */
function stepRunning(script: string): string {
  const lines = readFileSync(CI, "utf8").split("\n");
  const job = script === "check:growth" ? "  gates-2:" : "  gates:";
  const start = lines.findIndex((l) => l === job);
  if (start < 0) throw new Error(`job ${job.trim()} not found in ci.yml`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[a-z][\w-]*:/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const bodies: string[] = [];
  for (let i = start; i < end; i++) {
    if (!/^ {6}- name: /.test(lines[i]!)) continue;
    let j = i + 1;
    while (j < end && !/^ {6}- name: /.test(lines[j]!)) j++;
    const body = lines.slice(i, j).join("\n");
    // Only the step that RUNS it, not the one that records its baseline.
    if (new RegExp(`bun run ${script}( -- --base=\\S+)?$`, "m").test(body)) bodies.push(body);
  }
  if (bodies.length !== 1) {
    throw new Error(`expected exactly one step running \`${script}\`, found ${bodies.length}`);
  }
  return bodies[0]!;
}

/**
 * The `run:` block of that step, dedented, with the gate itself replaced by a
 * subshell returning `code`. Everything around it is the CI bytes, untouched.
 */
function shellOf(script: string, code: number): string {
  const lines = stepRunning(script).split("\n");
  const at = lines.findIndex((l) => /^\s*run: \|\s*$/.test(l));
  if (at < 0) throw new Error(`step running \`${script}\` has no run: block`);
  const body = lines.slice(at + 1);
  const indent = body.find((l) => l.trim().length > 0)?.match(/^\s*/)?.[0] ?? "";
  const dedented = body.map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l));
  const gate = dedented.findIndex((l) => l.trim() === `bun run ${script}` || l.trim().startsWith(`bun run ${script} -- --base=`));
  if (gate < 0) throw new Error(`gate line for \`${script}\` not found in its run: block`);
  dedented[gate] = `( exit ${code} )`;
  return dedented.join("\n");
}

/** Run that block under bash and report what CI would have seen. */
function runStep(script: string, code: number): { code: number; out: string } {
  const run = spawnSync("bash", ["-c", shellOf(script, code)], {
    encoding: "utf8",
    // The step branches on the runner kind: do not inherit it from the machine running the test.
    // GROUP_BASE_SHA=HEAD: the step fetches a base it cannot find, and a shallow checkout has no HEAD^1.
    env: { ...process.env, RUNNER_ENVIRONMENT: "github-hosted", GROUP_BASE_SHA: "HEAD" },
  });
  return { code: run.status ?? -1, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

describe("i cancelli di performance hanno un terzo esito, e si vede", () => {
  for (const script of ABSTAINING_GATES) {
    it(`${script}: l'uscita 2 non ferma la run ma lascia un warning annotato`, () => {
      const body = stepRunning(script);
      expect(body).toMatch(/if \[ "\$rc" -eq 2 \]; then/);
      expect(body).toMatch(/echo "::warning title=/);
      expect(body).toMatch(/exit "\$rc"/);
    });

    it(`${script}: l'astensione non e' piu' ingoiata in silenzio`, () => {
      // `|| test $? -eq 2` passes the step with no trace: indistinguishable
      // from a measurement that went well.
      expect(stepRunning(script)).not.toMatch(/\|\| test \$\? -eq 2/);
    });

    it(`${script}: ESEGUITO, un 2 esce 0 e lascia la riga ::warning`, () => {
      const { code, out } = runStep(script, 2);
      expect(code).toBe(0);
      expect(out).toMatch(/^::warning title=/m);
    });

    it(`${script}: ESEGUITO, un 1 ferma lo step e non lo annota`, () => {
      // The abstention must not become an umbrella: a MEASURED overrun has to
      // keep coming out of this same block as a failure.
      const { code, out } = runStep(script, 1);
      expect(code).toBe(1);
      expect(out).not.toContain("::warning");
    });

    it(`${script}: ESEGUITO, un verde resta verde e muto`, () => {
      const { code, out } = runStep(script, 0);
      expect(code).toBe(0);
      expect(out).not.toContain("::warning");
    });
  }

  it("check:route-latency gets the base commit: without it the runner CPU is what gets judged", () => {
    expect(stepRunning("check:route-latency")).toMatch(/^\s*bun run check:route-latency -- --base="\$base"$/m);
  });

  it("check:bundle NON si astiene: e' deterministico, e blocca sempre", () => {
    // Same bytes on any machine, so "not measurable" does not exist for it.
    // Giving it an exit 2 would be handing it an excuse it cannot have.
    expect(stepRunning("check:bundle")).not.toMatch(/-eq 2/);
  });

  it("check:bundle non ha proprio un blocco di shell dove nascondere un'uscita", () => {
    // A one-line `run:` hands the exit code straight to the runner: there is
    // no `if` in between, so no code can be turned into a green here. The three
    // gates above earn their branch by being able to fail to measure; this one
    // would only be borrowing an excuse.
    expect(stepRunning("check:bundle")).toMatch(/^\s*run: bun run check:bundle\s*$/m);
  });
});

describe("check:ink sa dire «non ho misurato»", () => {
  const src = readFileSync(join(ROOT, "scripts/check-ink-latency.ts"), "utf8");

  // The other four exit points of this script are asserted by RUNNING it, over
  // in `check-ink-exit-codes.test.ts`. Only this one stays a source scan,
  // because reaching it means making a real Playwright run fail.
  it("la misura che non parte e' un'astensione, non una regressione", () => {
    // The Playwright run failing means nothing was measured. The app being
    // broken is judged by the E2E job, which runs this same spec.
    const branch = /playwright exit \$\{run\.status\}[\s\S]{0,400}?return (\w+);/.exec(src);
    expect(branch?.[1]).toBe("NOT_MEASURED");
  });
});

describe("performance/spec.md dice quali budget bloccano", () => {
  const spec = readFileSync(SPEC, "utf8");

  it("non si dichiara piu' senza applicazione mentre quattro cancelli girano", () => {
    expect(spec).not.toMatch(/automated enforcement are future work/);
  });

  it("nomina tutti e quattro i cancelli", () => {
    for (const script of [...ABSTAINING_GATES, "check:bundle"]) {
      expect(spec).toContain(script);
    }
  });

  it("scrive la regola dei due esiti non-verdi", () => {
    expect(spec).toMatch(/exit 1 = measured, and over budget/i);
    expect(spec).toMatch(/exit 2 = not measured/i);
  });
});

describe("the growth budget builds the client before its bench", () => {
  it("a build:client step precedes check:growth", () => {
    const ci = readFileSync(CI, "utf8");
    const job = ci.slice(ci.indexOf("\n  gates-2:"));
    const build = job.indexOf("run: bun run build:client");
    const bench = job.indexOf("bun run check:growth");
    expect(build).toBeGreaterThan(0);
    expect(build).toBeLessThan(bench);
  });
});
