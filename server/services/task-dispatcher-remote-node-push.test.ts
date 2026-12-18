/**
 * A card sent back to a node while its delivery branch exists only in the local checkout:
 * the branch is pushed to origin BEFORE the node brief; a failed push keeps the card in todo.
 *
 * @covers KANBAN-NODE-PUSH-01
 */
import { describe, it, expect } from "bun:test";
import { TASK, MACHINE, harness, dispatch } from "./task-dispatcher-remote-node-test-support";

describe("ramo di consegna solo in locale", () => {
  it("viene spinto su origin prima di affidare la card al nodo", async () => {
    const pushed: string[] = [];
    const h = harness({ ensureBranchOnOrigin: async ({ branch }) => { pushed.push(branch); return { ok: true as const }; } });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/yielding-guild' WHERE id = ?", [TASK]);
    await dispatch(h);
    expect(pushed).toEqual(["topics/yielding-guild"]);
  });

  it("con la spinta che fallisce la card resta in todo col motivo, non in backlog", async () => {
    const h = harness({ ensureBranchOnOrigin: async () => ({ ok: false as const, reason: "push rifiutato: rete" }) });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/yielding-guild' WHERE id = ?", [TASK]);
    await dispatch(h);
    const t = h.task();
    expect(t.status).toBe("todo");
    expect(`${t.dispatchError ?? ""} ${h.comments().map((c) => c.content).join(" ")}`).toContain("push rifiutato: rete");
    expect(t.machineId).toBe(MACHINE);
  });
});
