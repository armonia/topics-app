/**
 * A card sent back to a node while its delivery branch exists only in the local checkout:
 * the branch is pushed to origin BEFORE the node brief; a failed push keeps the card in todo.
 *
 * @covers KANBAN-NODE-PUSH-01
 */
import { describe, it, expect } from "bun:test";
import { TASK, MACHINE, delegatedPolicy, harness, dispatch } from "./task-dispatcher-remote-node-test-support";

describe("ramo di consegna solo in locale", () => {
  it("anche per una card delegata la spinta precede il brief", async () => {
    const calls: string[] = [];
    const h = harness(
      {
        ensureBranchOnOrigin: async ({ branch }) => { calls.push(`push:${branch}`); return { ok: true }; },
        createRun: async () => { calls.push("brief"); return { runId: "run-1" }; },
      },
      { delegatedPolicyForTask: () => delegatedPolicy() },
    );
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/yielding-guild', delegated_start_capability_id = 'capability-confined' WHERE id = ?", [TASK]);
    await dispatch(h);
    expect(calls).toEqual(["push:topics/yielding-guild", "brief"]);
    expect(h.created[0]?.body).toMatchObject({ baseBranch: "topics/yielding-guild" });
  });

  it("viene spinto su origin prima di affidare la card al nodo", async () => {
    const pushed: string[] = [];
    const h = harness({ ensureBranchOnOrigin: async ({ branch }) => { pushed.push(branch); return { ok: true as const }; } });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/yielding-guild' WHERE id = ?", [TASK]);
    await dispatch(h);
    expect(pushed).toEqual(["topics/yielding-guild"]);
  });

  it("dopo ripetuti push falliti la card resta in todo col motivo anche oltre il tetto delle attese del nodo", async () => {
    const h = harness({ ensureBranchOnOrigin: async () => ({ ok: false as const, reason: "push rifiutato: rete" }) });
    h.seed();
    h.db.run(
      "UPDATE tasks SET delivery_branch = 'topics/yielding-guild', wait_streak = 7, wait_since = '2000-01-01T00:00:00Z' WHERE id = ?",
      [TASK],
    );
    await dispatch(h);
    const t = h.task();
    expect(t.status).toBe("todo");
    expect(`${t.dispatchError ?? ""} ${h.comments().map((c) => c.content).join(" ")}`).toContain("push rifiutato: rete");
    expect(t.machineId).toBe(MACHINE);
    expect(h.created).toEqual([]);
  });

  it("a card sent back after its delivery (branch kept as prior_branch only) pushes it before the brief", async () => {
    const calls: string[] = [];
    const h = harness({
      ensureBranchOnOrigin: async ({ branch }) => { calls.push(`push:${branch}`); return { ok: true as const }; },
      createRun: async () => { calls.push("brief"); return { runId: "run-1" }; },
    });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = NULL, prior_branch = 'topics/forgotten-epoch' WHERE id = ?", [TASK]);
    await dispatch(h);
    expect(calls).toEqual(["push:topics/forgotten-epoch", "brief"]);
    expect(h.created[0]?.body).toMatchObject({ baseBranch: "topics/forgotten-epoch" });
  });

  it("a refused push of the prior branch keeps the card in todo, never in backlog, and no run starts", async () => {
    const h = harness({ ensureBranchOnOrigin: async () => ({ ok: false as const, reason: "push rifiutato: rete" }) });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = NULL, prior_branch = 'topics/forgotten-epoch' WHERE id = ?", [TASK]);
    await dispatch(h);
    expect(h.task().status).toBe("todo");
    expect(h.created).toEqual([]);
  });

  it("a branch already on origin is asked once and the run carries it unchanged", async () => {
    const asked: string[] = [];
    const h = harness({ ensureBranchOnOrigin: async ({ branch }) => { asked.push(branch); return { ok: true as const }; } });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/urgent-piper' WHERE id = ?", [TASK]);
    await dispatch(h);
    expect(asked).toEqual(["topics/urgent-piper"]);
    expect(h.created).toHaveLength(1);
    expect(h.task().status).not.toBe("backlog");
  });
});
