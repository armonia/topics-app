/**
 * The green of «Rust server» is what a release waits for, so the contract
 * without Bun must be able to make it red: every slice and every other contract
 * file, through the counter that exits 1 on a failed case and on an entry that
 * never ran. A text scan, like the tests that read ci.yml.
 *
 * The board also takes a card's CI for green only with that run, so a pull
 * request on the server's sources must start one.
 *
 * @covers RUSTSRV-11, RUSTSRV-12
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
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

test("the slow message files run in one round with Bun, the one where Rust serves the chat", () => {
  const rounds = WORKFLOW.split("\n").filter((line) => line.includes("TOPICS_CONTRACT_SERVER_CMD=") && /bun (run test:contract|test \$quick)/.test(line));
  expect(rounds).toHaveLength(4);
  const whole = rounds.filter((line) => line.includes("bun run test:contract"));
  expect(whole).toHaveLength(1);
  expect(whole[0]).toContain("TOPICS_RUST_SLICES=all");
  const left = WORKFLOW.match(/grep -vE '\/\(([a-z|-]+)\)/)![1]!.split("|");
  // A renamed file would slip back into every round without a word.
  for (const name of left) expect(existsSync(join(import.meta.dir, "../contract", `${name}.test.ts`))).toBe(true);
});

test("the merge queue runs the two contracts when server/ or shared/ changed, and builds no other system", () => {
  const job = (name: string) => WORKFLOW.split(/^ {2}(?=[a-z0-9-]+:$)/m).find((part) => part.startsWith(`${name}:`)) ?? "";
  expect(WORKFLOW).toContain("merge_group:\n    types: [checks_requested]");
  expect(job("scope")).toContain("grep -qE '^(server|runtime|shared)/'");
  expect(job("contract")).toContain("needs.scope.outputs.contract != 'false'");
  expect(job("contract")).toContain("part: [with-bun, without-bun]");
  expect(job("build")).toContain("if: github.event_name != 'merge_group'");
  expect(job("macos-arm64")).toContain("github.event_name != 'merge_group'");
});

test("a pull request on the server's sources starts the workflow the board asks about", () => {
  expect(WORKFLOW).toMatch(/^name: Rust server$/m);
  const paths = JSON.parse(WORKFLOW.match(/^ {2}pull_request:\n(?: {4}#.*\n)* {4}paths: (\[.+\])$/m)![1]!);
  for (const path of ["native/**", "server-rs/**", "runtime/db/migrations/**", "tests/contract/**"]) expect(paths).toContain(path);
});
