/**
 * THE GUARDS THAT MEASURE UNDER A MINUTE LIVE IN `gates:fast`, AND ONLY THERE.
 *
 * The CI step «Static guard rails» used to run them one by one, so a violation
 * stopped the delivery only after a CI round of ~37 minutes. They moved into
 * the `gates:fast` script, which the delivery gate runs first: one list, two
 * callers. This pins both halves: each moved guard is in the list, and the CI
 * step does not name it again (a second copy would run it twice and drift).
 * Durations measured 2026-12-19 on a clean checkout: every guard under 11 s
 * except `lint` (102 s) and `check:names` (needs the network and origin/main),
 * which stay in the CI step.
 * @covers KANBAN-15
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gateCommands } from "../../scripts/gates-ci";

const ROOT = join(import.meta.dir, "../..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as { scripts: Record<string, string> };
const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf-8");

const MOVED = [
  "check:any", "check:any-budget", "check:ref-callbacks", "check:nul", "check:eol", "check:api-door",
  "check:deadcode", "check:deadcode-prod", "check:eslint-disable", "check:test-skips", "check:emdash",
  "check:backup-residue", "check:route-shadowing", "check:typography", "check:ui-fixtures",
  "check:ui-isolation", "check:ui-language", "check:identifier-language", "check:tmp-canonical",
  "check:module-mock-restore", "check:spec-coverage", "check:gates-orfani", "lint:openspec",
];
const STAYS_IN_CI = ["lint", "check:names"];

describe("gates:fast owns the fast CI guards", () => {
  const chain = pkg.scripts["gates:fast"]!.split(" && ").map((c) => c.trim());

  it("runs every moved guard", () => {
    for (const name of MOVED) expect(chain).toContain(`bun run ${name}`);
  });

  it("is named by the CI step, and the CI step no longer repeats a moved guard", () => {
    const cmds = gateCommands(ci)!;
    expect(cmds).toContain("bun run gates:fast");
    for (const name of MOVED) expect(cmds).not.toContain(`bun run ${name}`);
    for (const name of STAYS_IN_CI) expect(chain).not.toContain(`bun run ${name}`);
  });

  it("lists no guard twice", () => {
    expect(new Set(chain).size).toBe(chain.length);
  });
});
