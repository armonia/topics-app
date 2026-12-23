/**
 * @covers CHAT-04
 */
import { describe, it, expect } from "bun:test";
import { promptNumbers } from "./prompt-number";

describe("promptNumbers (server, whole thread)", () => {
  it("counts only what the person typed", () => {
    const thread = [
      { id: "u1", role: "user", content: "prima" },
      { id: "a1", role: "assistant", content: "ok" },
      { id: "n1", role: "user", content: "Objective still open: x", blocks: [{ kind: "goal-nudge", attempt: 1 }] },
      { id: "e1", role: "user", content: "You are the exclusive owner of task 1" },
      { id: "u2", role: "user", content: "seconda" },
    ] as const;
    const got = promptNumbers(thread as never, new Set(["e1"]));
    expect([...got]).toEqual([["u1", 1], ["u2", 2]]);
  });

  it("does not count a scheduled job's turn as a person's prompt (R16)", () => {
    const thread = [
      { id: "u1", role: "user", content: "prima" },
      { id: "j1", role: "user", content: "run the job", blocks: [{ kind: "scheduled-job", jobId: "j", runId: "r" }] },
    ] as const;
    const got = promptNumbers(thread as never);
    expect([...got]).toEqual([["u1", 1]]);
  });

  it("does not count unmarked machine texts nor what another agent wrote", () => {
    const thread = [
      { id: "u1", role: "user", content: "prima" },
      { id: "m1", role: "user", content: "Il limite d'uso è passato: riprendi esattamente da dove ti eri fermato, senza rifare" },
      { id: "m2", role: "user", content: "[Topics] The server restarted in the middle of your previous turn. Go on" },
      { id: "g1", role: "user", content: "fatto, guarda", blocks: [{ kind: "agent-message" }] },
      { id: "u2", role: "user", content: "il limite d'uso è passato?" },
    ] as const;
    expect([...promptNumbers(thread as never)]).toEqual([["u1", 1], ["u2", 2]]);
  });
});
