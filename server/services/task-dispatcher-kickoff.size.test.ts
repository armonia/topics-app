/**
 * @covers KANBAN-59
 *
 * Size budget of the text every board agent receives at start (and rereads every
 * turn). A rule lives in ONE place (a gate, a tool description, docs/board-protocol.md);
 * the kickoff only points to it. This fails when the envelope grows back.
 */
import { describe, test, expect } from "bun:test";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LESSONS_FILE_NAME, LESSONS_MAX_LINES, LESSONS_MAX_LINE_CHARS } from "./kickoff-lessons";
import { createKickoff } from "./task-dispatcher-kickoff";
import type { DispatcherCtx } from "./task-dispatcher-context";

const KICKOFF_MAX_BYTES = 16_500;
const FAN_OUT_MAX_BYTES = 7_000;
/** Literal on purpose: the lessons block is worth at most ~2.2 kB, so base + block stays under this. */
const KICKOFF_WITH_LESSONS_MAX_BYTES = 18_700;

/** Runs `fn` with APP_DATA_DIR pointing at an empty temp dir (or one holding `lessons`), never the real one. */
function withDataDir<T>(lessons: string | null, fn: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), "kickoff-size-"));
  const prev = process.env.APP_DATA_DIR;
  process.env.APP_DATA_DIR = dir;
  try {
    if (lessons !== null) writeFileSync(join(dir, LESSONS_FILE_NAME), lessons);
    return fn();
  } finally {
    if (prev === undefined) delete process.env.APP_DATA_DIR; else process.env.APP_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

function build() {
  const db = freshDb();
  db.run(
    "INSERT INTO tasks (id, project_id, text, description, bar, status, created_at, updated_at) VALUES ('t1', ?, 'Card title', 'Card description', 'then `bun test x.test.ts` exits 0', 'todo', 'x', 'x')",
    [PID],
  );
  const svc = createTaskService(db);
  const task = svc.get("t1")!.task;
  const k = createKickoff({ core: { deps: { svc } } } as unknown as DispatcherCtx);
  return { kickoff: k.buildKickoff(task), fanout: k.buildFanoutKickoff(task, 1, 2) };
}

// The main-sync rule (rebase wording) counts against this budget: keep it short.
describe("kickoff size budget", () => {
  const { kickoff, fanout } = withDataDir(null, build);
  test(`buildKickoff <= ${KICKOFF_MAX_BYTES} B`, () => {
    console.log(`kickoff bytes: ${Buffer.byteLength(kickoff)}`);
    expect(Buffer.byteLength(kickoff)).toBeLessThanOrEqual(KICKOFF_MAX_BYTES);
  });
  test(`buildFanoutKickoff <= ${FAN_OUT_MAX_BYTES} B`, () => {
    console.log(`fanout bytes: ${Buffer.byteLength(fanout)}`);
    expect(Buffer.byteLength(fanout)).toBeLessThanOrEqual(FAN_OUT_MAX_BYTES);
  });
});

describe("kickoff size budget with a lessons file at the cap", () => {
  test(`worst-case lessons file stays <= ${KICKOFF_WITH_LESSONS_MAX_BYTES} B`, () => {
    const full = Array.from({ length: LESSONS_MAX_LINES + 5 }, () => "x".repeat(LESSONS_MAX_LINE_CHARS)).join("\n");
    const { kickoff } = withDataDir(full, build);
    console.log(`kickoff bytes with full lessons: ${Buffer.byteLength(kickoff)}`);
    expect(Buffer.byteLength(kickoff)).toBeLessThanOrEqual(KICKOFF_WITH_LESSONS_MAX_BYTES);
  });
});

describe("rules no code enforces live in the kickoff or in the tool the agent is using", () => {
  const { kickoff } = withDataDir(null, build);
  test("kickoff keeps the node-without-screenshot rule and the wide human_ask examples", () => {
    expect(kickoff).toContain("pin it to the machine that can take the photo");
    expect(kickoff).toContain("push notifications, Discord presence");
  });
  test("tool descriptions carry the wait and confirmation rules", async () => {
    const { toolsForProfile } = await import("../mcp/topics-mcp-server");
    const { OUTBOUND_TOOLS } = await import("../mcp/outbound-tools");
    const wait = toolsForProfile("dispatch").find((t) => t.name === "wait_for_condition")!;
    expect(wait.description).toContain("Ask the person only if the condition needs THEM");
    for (const name of ["send_mail", "google_call"]) {
      const d = OUTBOUND_TOOLS.find((t) => t.name === name)!.description;
      expect(d).toContain("ONE CONFIRMATION PER CARD AT A TIME");
      expect(d).toContain("do not wait for a comment before calling");
    }
  });
});
