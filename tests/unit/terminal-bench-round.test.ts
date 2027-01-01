/**
 * The harness of bench/terminal-bench is Python and plain node, and keeps its
 * tests beside it: the brake and the resume of a round, the count per arm, and
 * what a card's delivery leaves in the task folder. They run here with the rest.
 *
 * @covers TBENCH-01 @covers BENCH-04
 */
import { expect, test } from "bun:test";
import { join, resolve } from "node:path";

const bench = resolve(import.meta.dir, "../../bench/terminal-bench");

const run = (cmd: string[]) => {
  const out = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { exit: out.exitCode, said: `${out.stdout}${out.stderr}` };
};

test("the rules of a round and the count per arm", () => {
  const { exit, said } = run(["python3", "-m", "unittest", "discover", "-s", bench]);
  expect(exit, said).toBe(0);
}, 60_000);

test("what a card's worktree brings back to the task folder", () => {
  const { exit, said } = run(["node", "--test", join(bench, "driver.test.mjs")]);
  expect(exit, said).toBe(0);
}, 60_000);
