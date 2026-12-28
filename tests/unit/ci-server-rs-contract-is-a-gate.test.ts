/**
 * The green of «Rust server» is what a release waits for, so the contract
 * without Bun must be able to make it red: every slice and every other contract
 * file, through the counter that exits 1 on a failed case and on an entry that
 * never ran. A text scan, like the tests that read ci.yml.
 *
 * The board also takes a card's CI for green only with that run, so a pull
 * request on the server's sources must start one.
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

test("a pull request on the server's sources starts the workflow the board asks about", () => {
  expect(WORKFLOW).toMatch(/^name: Rust server$/m);
  const paths = JSON.parse(WORKFLOW.match(/^ {2}pull_request:\n(?: {4}#.*\n)* {4}paths: (\[.+\])$/m)![1]!);
  for (const path of ["native/**", "server-rs/**", "server/db/migrations/**", "tests/contract/**"]) expect(paths).toContain(path);
});
