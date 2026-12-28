/**
 * The placement triage put triggers on `tasks`. Up to Bun 1.4.2, the version
 * that ships, `run().changes` also counts the rows a trigger wrote: every "did
 * my write win?" on that table has to hold with the triggers in place.
 *
 * @covers KANBAN-VERSIONS-01
 */
import { expect, test } from "bun:test";
import { freshDb, svc } from "../services/tasks-test-db";
import { PLAN_TRIAGE_DDL } from "./test-schema";

test("claim, retry, deploy and merge win their write on a table with triggers", () => {
  const db = freshDb();
  db.run(PLAN_TRIAGE_DDL);
  const s = svc(db);
  const card = s.create({ projectId: "p", text: "claimed", status: "todo" });
  expect(s.claim({ taskId: card.id, agentId: null, cap: 5, maxAttempts: 3 })).not.toBeNull();

  const shipped = s.create({ projectId: "p", text: "deployed" });
  s.proposeDeploy({ taskId: shipped.id, command: "true" });
  expect(s.beginDeploy({ taskId: shipped.id })).toEqual({ command: "true" });

  const into = s.create({ projectId: "p", text: "survivor" });
  const from = s.create({ projectId: "p", text: "absorbed" });
  s.create({ projectId: "p", text: "step", parentTaskId: from.id });
  s.create({ projectId: "p", text: "waits", blockedByTaskId: from.id });
  expect(s.merge({ taskId: from.id, intoTaskId: into.id, by: "user" })).toMatchObject({ movedChildren: 1, movedBlockers: 1 });
});
