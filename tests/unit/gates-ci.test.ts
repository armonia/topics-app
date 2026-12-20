/**
 * `bun run gates:ci` reads its command list from ci.yml: a parse that finds
 * nothing would be a green that measured nothing, so the real workflow is
 * parsed here too and a renamed step turns this red.
 * @covers GATE-04
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gateCommands, gatesJob, untrackedCode } from "../../scripts/gates-ci";

const FIXTURE = `jobs:
  unit:
    steps:
      - name: Unit
        run: bun run typecheck
  gates:
    steps:
      - name: Lint
        run: bun run lint
      - name: Static guard rails (a / b)
        run: |
          bun run check:any
          # bun run check:commented-out
          bun run gates:fast
          bun run lint:openspec
          bun run check:names --strict
          node_modules/.bin/spec-flow check-intersections
      - name: Next step
        run: bun run check:after-the-step
  growth:
    steps:
      - run: bun run typecheck
`;

describe("gates:ci parsing", () => {
  it("keeps only the bare check/gates/lint lines of the guard rails step, plus lint", () => {
    expect(gateCommands(FIXTURE)).toEqual([
      "bun run check:any",
      "bun run gates:fast",
      "bun run lint:openspec",
      "bun run lint",
    ]);
  });

  it("adds typecheck only when the gates job itself runs it", () => {
    const withTypeCheck = FIXTURE.replace("      - name: Lint\n", "      - name: Typecheck\n        run: bun run typecheck\n      - name: Lint\n");
    expect(gateCommands(withTypeCheck)).toContain("bun run typecheck");
    expect(gatesJob(FIXTURE)).not.toContain("growth");
  });

  it("returns null, not an empty list, when the step is missing", () => {
    expect(gateCommands(FIXTURE.replace("Static guard rails", "Renamed"))).toBeNull();
  });

  it("flags untracked code files only", () => {
    expect(untrackedCode(["a.ts", "b.md", "c.tsx", "d.mjs", "e.rs", "f.css", "g.json"])).toEqual([
      "a.ts",
      "c.tsx",
      "d.mjs",
      "e.rs",
      "f.css",
    ]);
  });

  it("parses the real ci.yml into a list that still measures something", () => {
    const ci = readFileSync(resolve(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8");
    const cmds = gateCommands(ci);
    expect(cmds).not.toBeNull();
    // The fast guards are ONE line now (`gates:fast`, which holds them all).
    expect(cmds!.length).toBeGreaterThanOrEqual(4);
    expect(cmds).toContain("bun run gates:fast");
    expect(cmds).toContain("bun run lint");
    expect(cmds).toContain("bun run typecheck");
  });
});
