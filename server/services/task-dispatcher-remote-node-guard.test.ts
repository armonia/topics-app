/**
 * A branch the push-guard refuses goes back to the agent that wrote it, with the
 * guard's list; it does not sit in backlog blocked where nobody sees it.
 *
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { TASK, MACHINE, harness, dispatch } from "./task-dispatcher-remote-node-test-support";

const FINDINGS = "✗ refs/heads/topics/x -> refs/heads/topics/x pubblicherebbe 1 commit con un nome\n    abc1234 test: tests/foo.test.ts:12 nome reale";
const refuse = async () => ({ ok: false as const, reason: "push rifiutato: hook", guard: FINDINGS });

describe("push rifiutato dal push-guard", () => {
  it("la card torna in todo all'agente, sulla macchina locale, con l'elenco nel thread", async () => {
    const h = harness({ ensureBranchOnOrigin: refuse });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/x' WHERE id = ?", [TASK]);
    await dispatch(h);
    const t = h.task();
    expect(t.status).not.toBe("backlog");
    expect(t.dispatchState).not.toBe("blocked");
    expect(t.machineId).not.toBe(MACHINE);
    const note = h.comments().find((c) => c.content.includes("Push rifiutato dal push-guard"));
    expect(note?.content).toContain("tests/foo.test.ts:12");
    expect(note?.content).toContain("dati finti");
  });

  it("il secondo rifiuto di fila, senza nessuno che parli in mezzo, la ferma col motivo", async () => {
    const h = harness({ ensureBranchOnOrigin: refuse });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/x' WHERE id = ?", [TASK]);
    h.svc.addComment({ taskId: TASK, author: "system", kind: "service", content: "Push rifiutato dal push-guard, ramo «topics/x»: prima volta" });
    await dispatch(h);
    const t = h.task();
    expect(t.status).toBe("backlog");
    expect(t.dispatchError ?? "").toContain("rifiutato di nuovo");
  });
});
