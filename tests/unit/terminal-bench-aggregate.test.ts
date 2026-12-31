/**
 * The full Terminal-Bench run has one jobs dir per sample: the aggregator must
 * count every sample and leave a task out until both arms have all of them.
 *
 * @covers BENCH-04
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../../bench/terminal-bench/aggregate.py");

function trial(dir: string, arm: string, task: string, reward: number) {
  const path = join(dir, arm, task, "run", `${task}__abc`);
  mkdirSync(path, { recursive: true });
  const result = {
    task_name: task,
    verifier_result: { rewards: { reward } },
    agent_result: { n_input_tokens: 100, n_cache_tokens: 60, n_output_tokens: 10 },
  };
  writeFileSync(join(path, "result.json"), JSON.stringify(result));
}

describe("terminal-bench aggregate over several samples", () => {
  test("counts passes per sample and reports incomplete tasks as missing", () => {
    const root = mkdtempSync(join(tmpdir(), "tbench-agg-"));
    try {
      const samples = [join(root, "s1"), join(root, "s2")];
      samples.forEach((dir, i) => {
        for (const arm of ["topics", "claude-code"]) {
          trial(dir, arm, "alpha", arm === "topics" || i === 0 ? 1 : 0);
          if (i === 0 || arm === "topics") trial(dir, arm, "beta", 1);
        }
        writeFileSync(join(dir, "tasks.txt"), "alpha\nbeta\n");
      });
      const out = join(root, "out.json");
      const run = Bun.spawnSync(["python3", script, samples.join(","), out, "model", "medium", "data@1"]);
      expect(run.exitCode).toBe(0);
      const report = JSON.parse(readFileSync(out, "utf8"));
      expect(report.samples).toBe(2);
      expect(report.tasks).toEqual(["alpha"]);
      expect(report.tasks_missing).toEqual(["beta"]);
      expect(report.topics).toMatchObject({ passed: 2, of: 2, input_tokens: 200 });
      expect(report.claude_code).toMatchObject({ passed: 1, of: 2 });
      expect(report.claude_code.per_task.alpha).toMatchObject({ passed: 1, of: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an arm that ran alone gets its own report", () => {
    const root = mkdtempSync(join(tmpdir(), "tbench-agg-"));
    try {
      trial(root, "jcode", "alpha", 1);
      trial(root, "jcode", "beta", 0);
      writeFileSync(join(root, "tasks.txt"), "alpha\nbeta\n");
      const out = join(root, "out.json");
      const run = Bun.spawnSync(["python3", script, root, out, "model", "medium", "data@1"]);
      expect(run.exitCode).toBe(0);
      const report = JSON.parse(readFileSync(out, "utf8"));
      expect(report.tasks_missing).toEqual([]);
      expect(report.jcode).toMatchObject({ passed: 1, of: 2 });
      expect(report.topics).toBeUndefined();
      expect(Object.keys(report.harbor_commands)).toEqual(["jcode"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
