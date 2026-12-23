/**
 * A Playwright bump in bun.lock runs the whole e2e tier on the pull request (card 0c27b44f).
 * The selector is tested in ci-changes.test.ts; here, that the workflow acts on its `e2e_full` output.
 *
 * @covers GATE-44
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "./workflow-expression.ts";

const doc = (Bun as unknown as { YAML: { parse(t: string): { jobs: Record<string, { if?: string }> } } }).YAML.parse(readFileSync(join(import.meta.dir, "..", ".github/workflows/ci.yml"), "utf8"));

const runsOnPullRequest = (job: string, e2eFull: string): unknown => {
  const ok = { result: "success", outputs: { e2e_full: e2eFull } };
  const ctx = {
    github: { event_name: "pull_request" },
    needs: { changes: ok, "prepare-e2e": { result: "success", outputs: {} } },
    vars: {},
    runner: {},
    matrix: {},
  };
  return evaluate(String(doc.jobs[job]?.if ?? "true").replace(/^\$\{\{|\}\}$/g, "").trim(), ctx as never);
};

describe("e2e_full on a pull request", () => {
  it("starts the plan and the shards when changes says so", () => {
    expect(runsOnPullRequest("prepare-e2e", "true")).toBeTruthy();
    expect(runsOnPullRequest("e2e", "true")).toBeTruthy();
  });
  it("starts nothing otherwise", () => {
    expect(runsOnPullRequest("prepare-e2e", "false")).toBeFalsy();
    expect(runsOnPullRequest("e2e", "false")).toBeFalsy();
  });
});
