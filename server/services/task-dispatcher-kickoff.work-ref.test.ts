/**
 * Work enters from a requirement (spec-flow D24): the CI refuses a pull request
 * that names none, and a board agent is told before it writes its first commit.
 *
 * @covers KANBAN-WORK-REF-01
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";
import { createKickoff } from "./task-dispatcher-kickoff";
import type { DispatcherCtx } from "./task-dispatcher-context";

type Step = { name?: string; if?: string; run?: string; env?: Record<string, string> };
type Workflow = { on: Record<string, unknown>; jobs: Record<string, { steps?: Step[] }> };

function envelopes() {
  const db = freshDb();
  db.run(
    "INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at) VALUES ('t1', ?, 'Card title', 'Card description', 'todo', 'x', 'x')",
    [PID],
  );
  const svc = createTaskService(db);
  const task = svc.get("t1")!.task;
  const k = createKickoff({ core: { deps: { svc } } } as unknown as DispatcherCtx);
  return { kickoff: k.buildKickoff(task), fanout: k.buildFanoutKickoff(task, 1, 2) };
}

describe("the agent of a card is told", () => {
  const { kickoff, fanout } = envelopes();
  for (const [which, text] of [["kickoff", kickoff], ["fanout", fanout]] as const) {
    test(`${which} asks for the trailer in every commit, and for the requirement first`, () => {
      expect(text).toContain("`Req: <ID>`");
      expect(text).toContain("`Change: <name>`");
      expect(text).toContain("end every commit message with");
      expect(text).toContain("write the requirement first");
    });
  }
});

describe("a pull request without a reference does not merge", () => {
  const ci = (Bun as unknown as { YAML: { parse(t: string): Workflow } }).YAML.parse(
    readFileSync(join(import.meta.dir, "..", "..", ".github/workflows/ci.yml"), "utf8"),
  );
  const step = (ci.jobs.gates?.steps ?? []).find((s) => (s.run ?? "").includes("check-work-ref"));

  test("the gates job runs check-work-ref on pull requests and merge groups", () => {
    expect(Object.keys(ci.on)).toEqual(expect.arrayContaining(["pull_request", "merge_group"]));
    expect(step).toBeDefined();
    expect(step!.if).toContain("github.event_name == 'pull_request'");
    expect(step!.if).toContain("github.event_name == 'merge_group'");
  });

  test("only commits count: the PR body never reaches the check", () => {
    expect(step!.env?.PR_BODY).toBeUndefined();
    expect(step!.run).not.toContain("--pr-body-file");
    expect(step!.run).not.toContain("${{");
  });

  test("a merge group is judged on its commits against the group's base", () => {
    expect(step!.env?.GROUP_BASE).toBe("${{ github.event.merge_group.base_sha }}");
    expect(step!.run).toContain('BASE="$GROUP_BASE"');
    expect(step!.run).toMatch(/spec-flow check-work-ref --base "\$BASE"\s*$/m);
  });
});
