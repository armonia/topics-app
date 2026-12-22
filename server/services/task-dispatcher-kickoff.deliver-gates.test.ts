/**
 * The agent runs the whole pre-delivery gate before review, not only the fast one:
 * the CI `gates` job went red on typecheck, dead code, demo and work-ref after a
 * delivery that had passed `gates:fast` alone.
 *
 * @covers KANBAN-59
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";
import { REAL_DATA_RULE, TOPICS_APP_KICKOFF_RULES } from "../../shared/board";
import { buildSensePrompt } from "./scheduled-review-sense";
import { createResume } from "./task-dispatcher-resume";
import { createKickoff } from "./task-dispatcher-kickoff";
import type { DispatcherCtx } from "./task-dispatcher-context";

function kickoff() {
  const db = freshDb();
  db.run(
    "INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at) VALUES ('t1', ?, 'Card title', 'Card description', 'todo', 'x', 'x')",
    [PID],
  );
  const svc = createTaskService(db);
  svc.updateBoardSettings(PID, { kickoffRules: TOPICS_APP_KICKOFF_RULES });
  const k = createKickoff({ core: { deps: { svc } } } as unknown as DispatcherCtx);
  return k.buildKickoff(svc.get("t1")!.task);
}

describe("kickoff names the pre-delivery gate", () => {
  test("asks for gates:deliver and the command with its exit code, not gates:fast alone", () => {
    const text = kickoff();
    expect(text).toContain("bun run gates:deliver");
    expect(text).not.toContain("(here `bun run gates:fast`)");
    expect(text).toContain("PASTE the command and its exit code");
  });

  test("the gates:deliver script runs gates:fast and the checks gates:fast does not cover", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
    const cmd: string = pkg.scripts["gates:deliver"];
    expect(typeof cmd).toBe("string");
    for (const part of [
      "gates:fast",
      "typecheck",
      "check:deadcode-blindspots",
      "spec-flow check-work-ref",
    ]) {
      expect(cmd).toContain(part);
    }
    // Checks already in gates:fast must not run twice.
    expect(cmd).not.toContain("check:identifier-language");
    expect(cmd).not.toContain("check:spec-coverage");
    // check:demo (and build:landing, which only it needs) fail on a clean main: out of the script.
    expect(cmd).not.toContain("check:demo");
    expect(cmd).not.toContain("build:landing");
    // `&&` chain: any red check makes the whole script exit non-zero.
    expect(cmd).not.toContain(";");
    expect(cmd).not.toContain("||");
  });
});

describe("kickoff and resume demand tests on real producer data", () => {
  test("buildKickoff carries the real-data rule", () => {
    const text = kickoff();
    expect(text).toContain(REAL_DATA_RULE);
  });
  test("buildResume carries the real-data rule", () => {
    const db = freshDb();
    db.run(
      "INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at) VALUES ('t1', ?, 'Card title', 'Card description', 'todo', 'x', 'x')",
      [PID],
    );
    const svc = createTaskService(db);
    const k = createResume({ core: { deps: { svc } } } as unknown as DispatcherCtx);
    expect(k.buildResume(svc.get("t1")!.task, "feedback")).toContain(REAL_DATA_RULE);
  });
  test("the reviewer prompt carries the real-data rule", () => {
    const prompt = buildSensePrompt({ nonce: "n", title: "t", description: "d", thread: "", diff: "" } as unknown as Parameters<typeof buildSensePrompt>[0]);
    expect(prompt).toContain(REAL_DATA_RULE);
  });
});
