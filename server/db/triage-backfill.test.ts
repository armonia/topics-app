/**
 * The cards open when the placement triage arrives are queued to be proposed, never moved.
 *
 * @covers KANBAN-VERSIONS-01
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { freshDb, svc } from "../services/tasks-test-db";
import { PLAN_TRIAGE_DDL } from "./test-schema";

test("the backfill marks the open cards, a card born later is not marked", () => {
  const db: Database = freshDb();
  const s = svc(db);
  const before = s.create({ projectId: "p", text: "already open" });
  db.run(PLAN_TRIAGE_DDL);
  const after = s.create({ projectId: "p", text: "born later" });
  const marked = (id: string) => (db.query("SELECT first_pass AS n FROM triage_queue WHERE task_id = ?").get(id) as { n: number }).n;
  expect([marked(before.id), marked(after.id)]).toEqual([1, 0]);
});
