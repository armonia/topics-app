/**
 * The green of «Rust server» is what a release waits for, so the contract
 * without Bun must be able to make it red: every slice and every other contract
 * file, through the counter that exits 1 on a failed case and on an entry that
 * never ran. A text scan, like the tests that read ci.yml.
 *
 * @covers RUSTSRV-11
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOW = readFileSync(join(import.meta.dir, "../..", ".github/workflows/server-rs.yml"), "utf8");
const step = WORKFLOW.split(/^ {6}- /m).find((part) => part.includes("solo-count.ts")) ?? "";

test("the contract without Bun runs whole and its failures fail the job", () => {
  expect(step).toContain("matrix.part == 'without-bun'");
  // No entry named after the file: arguments would narrow the run.
  expect(step).toContain("bun tests/contract/solo-count.ts | tee solo-count.log || code=$?");
  expect(step).toContain('exit "${code:-0}"');
  expect(step).not.toContain("continue-on-error");
  expect(WORKFLOW).not.toContain("TOPICS_CONTRACT_SLICE=");
});
