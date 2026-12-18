/**
 * A land that finds nothing to merge closes the card with an approval, and that
 * approval is signed by whoever asked for the land (`resolveRequestSigner`), never a
 * hard-coded «user»: an unmarked script must not close a card as the person.
 *
 * @covers KANBAN-05
 */
import { test, expect } from "bun:test";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { createNothingToLand } from "./tasks-land-nothing";
import { freshDb } from "./tasks-test-support";

const PID = projectIdForPath("/repo");

for (const c of [
  // The board route turns the three callers into these signers (see tasks-board.signer.test.ts).
  { name: "interface", signer: "user", actor: "human" },
  { name: "unmarked loopback", signer: "agent:unknown", actor: "agent" },
  { name: "agent session", signer: "agent:abc", actor: "agent" },
] as const) {
  test(`empty land, ${c.name}: closes with done_actor=${c.actor}`, () => {
    const db = freshDb();
    const svc = createTaskService(db);
    const t = svc.create({ text: "feature", projectId: PID });
    db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [t.id]);
    const nothing = createNothingToLand({ svc, broadcastToAll: () => {}, opts: undefined, explain: () => {} });
    nothing.settle(PID, t.id, "vuoto", { verifiedEmpty: true, signer: c.signer });
    const row = db.prepare("SELECT status, done_actor FROM tasks WHERE id = ?").get(t.id) as { status: string; done_actor: string };
    expect(row).toEqual({ status: "done", done_actor: c.actor });
  });
}
