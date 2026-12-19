/**
 * A land that finds the delivered files already on main (another pull request's
 * squash) closes the card as landed, with the main commit as the recorded proof.
 *
 * @covers LAND-18
 */
import { test, expect } from "bun:test";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { createNothingToLand } from "./tasks-land-nothing";
import { freshDb } from "./tasks-test-support";

const PID = projectIdForPath("/repo");
const PROOF = "c2b4507b63aa1f0e2c0a11d5d7a4c8d0e1f2a3b4";

function setup() {
  const db = freshDb();
  const svc = createTaskService(db);
  const t = svc.create({ text: "feature", projectId: PID });
  db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [t.id]);
  const explained: string[] = [];
  const nothing = createNothingToLand({ svc, broadcastToAll: () => {}, opts: undefined, explain: (_p, _t, r) => explained.push(r) });
  return { svc, db, id: t.id, nothing, explained };
}

test("approved with the files already on main: done, and the main commit is recorded as the landing", () => {
  const { svc, db, id, nothing, explained } = setup();
  nothing.settle(PID, id, "stesso contenuto", { verifiedEmpty: true, signer: "user", landedOn: PROOF });
  const row = db.prepare("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string };
  expect(row.status).toBe("done");
  expect(explained).toEqual([]);
  const texts = svc.get(id)!.comments.map((c) => c.content).join("\n");
  expect(texts).toContain(PROOF.slice(0, 10));
});

test("nothing proven (no landedOn, not verified empty): the card stays in review with the explanation", () => {
  const { db, id, nothing, explained } = setup();
  nothing.settle(PID, id, "il commit non è su main", { verifiedEmpty: false, signer: "user" });
  const row = db.prepare("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string };
  expect(row.status).toBe("review");
  expect(explained).toEqual(["il commit non è su main"]);
});
