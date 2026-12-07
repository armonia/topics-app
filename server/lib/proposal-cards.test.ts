/**
 * @covers SCHED-04
 */
import { describe, expect, test } from "bun:test";
import { parseProposalSection, slugKey } from "./proposal-cards";

const DOC = `# Proposals
## Rules
- r1 | not this one
## Findings
- Slow Boot | Boot takes 9 s | measured twice
- slow-boot | duplicate key
- | no key
- bad-line
text that is not a bullet
## Later
- x | y
`;

describe("proposal cards", () => {
  test("reads only the named section, one card per key", () => {
    expect(parseProposalSection(DOC, "findings")).toEqual([{ key: "slow-boot", title: "Boot takes 9 s", detail: "measured twice" }]);
  });
  test("slugKey strips accents and punctuation", () => {
    expect(slugKey("  Più  lento!! ")).toBe("piu-lento");
  });
  test("missing section gives nothing", () => {
    expect(parseProposalSection(DOC, "nope")).toEqual([]);
  });
});
