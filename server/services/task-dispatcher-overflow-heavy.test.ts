/**
 * The overflow while a HEAVY turn holds this Mac, and a board whose model is
 * `claude-code:auto`: both kept every card off a free cloud seat (06/12/2026,
 * Cloud Claude online with 8 free seats, 46 todos, no move in the log).
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { harness, settleTwoRounds, CLOUD, PID } from "./task-dispatcher-overflow.harness";
import { cloudRunsModel } from "./dispatch-overflow";

function heavyAtWork(h: ReturnType<typeof harness>) {
  h.db.run("INSERT OR IGNORE INTO topics (id) VALUES ('topic-x')");
  h.db.run(
    `INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, dispatch_attempts, priority, dispatch_weight, dispatch_state, assigned_topic_id)
     VALUES ('heavy', ?, 'heavy at work', 'in_progress', '2026-10-30T09:00:00.000Z', '2026-10-30T09:00:00.000Z', 0, 2, 'heavy', 'working', 'topic-x')`,
    [PID],
  );
}

describe("overflow under a heavy turn", () => {
  it("a heavy turn holds the Mac, not the cloud: the waiting card takes the free cloud seat", async () => {
    const h = harness({ pcOnline: false });
    heavyAtWork(h);
    h.seed("c1");
    await settleTwoRounds(h);
    expect(h.task("c1").machineId).toBe(CLOUD);
    expect(h.thread("c1")).not.toContain("PESANTE al lavoro");
  });

  it("with no free seat elsewhere the card still waits for the heavy turn, with its line", async () => {
    const h = harness({ cloudOnline: false, pcOnline: false });
    heavyAtWork(h);
    h.seed("c1");
    await settleTwoRounds(h);
    expect(h.task("c1").machineId).toBeNull();
    expect(h.thread("c1")).toContain("PESANTE al lavoro");
  });

  it("a «solo Mac» card is not moved by the heavy turn either", async () => {
    const h = harness();
    heavyAtWork(h);
    h.seed("c1", { stayLocal: true });
    await settleTwoRounds(h);
    expect(h.task("c1").machineId).toBeNull();
  });
});

describe("board model claude-code:auto", () => {
  it("auto is the cloud's default, not a model it lacks", () => {
    expect(cloudRunsModel("claude-code:auto")).toBe(true);
    expect(cloudRunsModel("auto")).toBe(true);
    expect(cloudRunsModel("codex:auto")).toBe(false);
  });

  it("a card with no model on a claude-code:auto board goes to the cloud", async () => {
    const h = harness({ pcOnline: false });
    h.svc.updateBoardSettings(PID, { dispatchModel: "claude-code:auto" });
    h.seed("c1");
    await settleTwoRounds(h);
    expect(h.task("c1").machineId).toBe(CLOUD);
  });
});
