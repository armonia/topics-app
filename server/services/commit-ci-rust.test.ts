/** A green of ci.yml is not a green while the «Rust server» run of the commit is not.  @covers KANBAN-76 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { commitCi, createSharedCommitCi } from "./commit-ci-green";

const SHA = "a".repeat(40);
const run = (databaseId: number, workflowName: string, conclusion: string, more: object = {}) =>
  ({ databaseId, attempt: 1, headSha: SHA, workflowName, headBranch: "topics/card", status: conclusion ? "completed" : "in_progress", conclusion, url: `https://github.test/${databaseId}`, ...more });
const CI = run(1, "CI", "success");
const rust = (conclusion: string, more: object = {}) => run(2, "Rust server", conclusion, more);
const redJob = (name: string) => ({ databaseId: 9, name, status: "completed", conclusion: "failure", steps: [{ name: "Tests", status: "completed", conclusion: "failure" }] });

// The fake GitHub is a shell script.
describe.skipIf(process.platform === "win32")("the Rust server run of a commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "rust-ci-"));
  const oldPath = process.env.PATH;
  const put = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
  const reruns = () => readFileSync(join(dir, "reruns.log"), "utf8");
  /** ci.yml is green; `rustRuns` is what the commit and its branch list besides. */
  const github = (rustRuns: object[], onBranch: object[] = rustRuns) => {
    put("ci.json", [CI]);
    put("commit.json", [...rustRuns, CI]);
    put("branch.json", onBranch);
  };

  beforeAll(() => {
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  "run rerun"*) echo "$3" >> "${dir}/reruns.log" ;;
  "run view"*) cat "${dir}/jobs.json" ;;
  *"--workflow ci.yml"*) cat "${dir}/ci.json" ;;
  *"--branch"*) cat "${dir}/branch.json" ;;
  *) cat "${dir}/commit.json" ;;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    process.env.PATH = `${dir}${delimiter}${oldPath}`;
  });
  beforeEach(() => writeFileSync(join(dir, "reruns.log"), ""));
  afterAll(() => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });

  test("cancelled: run again once and waited for, even while the old attempt is still listed", async () => {
    github([rust("cancelled")]);
    expect((await commitCi(dir, SHA)).state).toBe("running");
    expect((await commitCi(dir, SHA)).state).toBe("running");
    expect(reruns()).toBe("2\n");
  });

  test("cancelled twice, or its branch moved on: not run again", async () => {
    github([rust("cancelled", { attempt: 2 })]);
    expect((await commitCi(dir, SHA)).state).toBe("absent");
    github([rust("cancelled", { databaseId: 3 })], [rust("", { headSha: "b".repeat(40) })]);
    expect((await commitCi(dir, SHA)).state).toBe("absent");
    expect(reruns()).toBe("");
  });

  test("red: red, with the jobs", async () => {
    github([rust("failure")]);
    put("jobs.json", { jobs: [redJob("contract (with-bun)")] });
    expect(await commitCi(dir, SHA)).toEqual({ state: "red", failed: ["contract (with-bun)"], url: "https://github.test/2" });
  });

  test("in progress: running", async () => {
    github([rust("")]);
    expect((await commitCi(dir, SHA)).state).toBe("running");
  });

  test("passed, or no Rust run at all: green", async () => {
    github([rust("success")]);
    expect((await commitCi(dir, SHA)).state).toBe("green");
    github([]);
    expect((await commitCi(dir, SHA)).state).toBe("green");
  });

  test("the shared list of the waiting deliveries asks the same", async () => {
    github([rust("")]);
    expect((await createSharedCommitCi(60_000)(dir, SHA)).state).toBe("running");
  });
});
