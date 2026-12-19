/**
 * A skipped row (`notMeasured`) is no red of the card and no evidence that the red is inherited: a card with its
 * own red `gates:fast` still bounces when two other review cards show the same skipped `test:touched:review`.
 *
 * @covers KANBAN-11
 */
import { describe, expect, test } from "bun:test";
import { createCiPhase } from "./tasks-ci-phase";
import { createTaskService } from "../services/tasks";
import { freshDb } from "./tasks-test-support";
import { inheritedRed } from "../services/red-bounce";

const fast = { name: "gates:fast", cmd: "bun run gates:fast", ok: false, code: 1, ms: 9, timedOut: false, tail: "boom" };
const skipped = { name: "test:touched:review", cmd: "x", ok: false, code: null, ms: 0, timedOut: false, tail: "", notMeasured: true };

function setRed(db: ReturnType<typeof freshDb>, id: string, rows: unknown[]) {
  db.prepare("UPDATE tasks SET status = 'review', checks_state = 'fail', checks_commit = 'abc1234', checks_json = ? WHERE id = ?").run(JSON.stringify(rows), id);
}

describe("redCommentOf and skipped rows", () => {
  test("own red gates:fast plus a skipped row on two other cards is still the card's own red", async () => {
    const db = freshDb(); const svc = createTaskService(db);
    const phase = createCiPhase({
      svc, db, broadcast: () => undefined, cardTurnIsLive: () => false, landDirect: () => null,
      whenLanded: () => null, tryAutoLand: async () => undefined, integrationRepo: async () => "/nonexistent",
    });
    const a = svc.create({ text: "a", projectId: "p1" } as never);
    const b = svc.create({ text: "b", projectId: "p1" } as never);
    const c = svc.create({ text: "c", projectId: "p1" } as never);
    setRed(db, a.id, [fast, skipped]);
    setRed(db, b.id, [skipped]);
    setRed(db, c.id, [skipped]);
    const comment = await phase.redCommentOf(a.id);
    expect(comment).not.toBeNull();
  });

  test("inherited only when EVERY measured red is", () => {
    const others = (n: string) => (n === "unit-ci" ? 5 : 0);
    expect(inheritedRed(["unit-ci", "gates:fast"], [], others)).toBeNull();
    expect(inheritedRed(["unit-ci"], [], others)).toBe("unit-ci");
    expect(inheritedRed([], ["unit"], others)).toBeNull();
  });
});
