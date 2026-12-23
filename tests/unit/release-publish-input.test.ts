/**
 * tauri-release.yml can hold a release back: `publish: false` leaves the draft
 * (assets + latest.json) and tags the commit immediately.
 *
 * WHY THIS TEST EXISTS. Card 09d4da43 needs 24 hours of trial on the Mac before
 * 2.5.152 reaches users. Three things must hold together: the input exists on
 * both entry points, the Publish step honours it (and a tag push still
 * publishes) while latest.json and the asset checks still run, and the tag is created up front via git/refs so a later manual
 * `gh release edit --draft=false` neither creates a tag nor re-fires the
 * workflow, which would make a duplicate draft.
 *
 * Text scan and not a YAML parse, like the other workflow tests: the repo has
 * no YAML dependency.
 * @covers RELEASE-03
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const WF = readFileSync(resolve(import.meta.dir, "../../.github/workflows/tauri-release.yml"), "utf8")
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

/** Body of a block that starts at `header` and ends at the next line indented no deeper. */
function block(header: RegExp, indent: number, src = WF): string {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => header.test(l));
  expect(start).toBeGreaterThanOrEqual(0);
  let end = start + 1;
  const re = new RegExp(`^ {0,${indent}}\\S`);
  while (end < lines.length && !re.test(lines[end]!)) end++;
  return lines.slice(start, end).join("\n");
}

describe("tauri-release publish input", () => {
  for (const entry of ["workflow_dispatch", "workflow_call"]) {
    it(`${entry} has a boolean publish input defaulting to true`, () => {
      const inputs = block(new RegExp(`^  ${entry}:`), 2);
      const pub = block(/^ {6}publish:/, 6, inputs);
      expect(inputs).toMatch(/^ {6}publish:/m);
      expect(pub).toMatch(/type: boolean/);
      expect(pub).toMatch(/default: true/);
    });
  }

  it("only the Publish step honours publish=false; the job and the checks still run", () => {
    const job = block(/^ {2}publish:/, 2);
    // The job itself must not depend on inputs.publish: latest.json is composed here.
    const jobIf = /^ {4}if: (.+)$/m.exec(job)?.[1] ?? "";
    expect(jobIf).not.toContain("inputs.publish");
    const step = block(/^ {6}- name: Publish the release/, 6, job);
    const cond = /^ {8}if: (.+)$/m.exec(step)?.[1] ?? "";
    expect(cond).toContain("format('{0}', inputs.publish) != 'false'");
    // `inputs.publish != false` would skip a tag push (null == false).
    expect(cond).not.toMatch(/inputs\.publish\s*!=\s*false/);
    for (const name of ["Compose and upload the single updater manifest", "Gli asset attesi ci sono tutti?"]) {
      const s = block(new RegExp(`^ {6}- name: ${name.replace(/[?]/g, "\\?")}`), 6, job);
      expect(s).not.toMatch(/^ {8}if:/m);
      expect(s).not.toContain("inputs.publish");
    }
    expect(job).toContain("assert-sig");
  });

  it("create-release tags the commit now through git/refs, only with publish=false", () => {
    const job = block(/^ {2}create-release:/, 2);
    const step = block(/^ {6}- name: Create the tag now/, 6, job);
    expect(job).toContain("Create the tag now");
    expect(step).toMatch(/if: .*format\('\{0\}', inputs\.publish\) == 'false'/);
    expect(step).toContain("git/refs");
    expect(step).toContain("refs/tags/$TAG");
    expect(step).toContain("github.token");
    // The tag exists before the release does.
    expect(job.indexOf("Create the tag now")).toBeLessThan(job.indexOf("Create or reuse the draft release"));
  });
});
