/**
 * A repeated empty block on a card whose work is already in main closes the card: it is not a question for a person.
 *
 * @covers KANBAN-132
 */
import { it, expect } from "bun:test";
import { CARD, PC, harness } from "./task-dispatcher-overflow.harness";
import { returnEmptyNodeRunToTodo } from "./task-dispatcher-remote-node-empty";

it("a repeated empty block on a card already in main closes it instead of asking", async () => {
  const h = harness();
  h.seed(CARD, { machineId: PC });
  h.db.run("UPDATE tasks SET status = 'done', delivery_commit = 'deadbeef' WHERE id = ?", [CARD]);
  h.svc.update({ taskId: CARD, actor: "human", by: "system", patch: { status: "todo" } });
  h.svc.addComment({ taskId: CARD, author: "agent", kind: "comment", content: "Same blocker as before." });
  const deps = {
    svc: h.svc, releaseAndEmit: (a: Parameters<typeof h.svc.release>[0]) => h.svc.release(a), emit: () => {}, log: () => {},
    deliveryLanded: async () => true, repoPathOfTask: () => "/tmp/alpha", lastBlock: new Map<string, string>(),
  };
  await returnEmptyNodeRunToTodo(deps, h.task(CARD), "Nodo cloud 1");
  const ok = await returnEmptyNodeRunToTodo(deps, h.task(CARD), "Nodo cloud 1");
  expect(ok).toBe(true);
  expect(h.task(CARD).status).toBe("done");
});
