/**
 * The reconciler's next step follows who does each step, read at every pass, and
 * the migration keeps the choices cards already had.
 * @covers KANBAN-RECON-03, KANBAN-RECON-04
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decide } from "../../server/services/reconciler/decide";
import { known, type CardFacts } from "../../server/services/reconciler/types";
import type { StepOwners } from "../../shared/step-owners";

const SHA = "a".repeat(40);
const AI: StepOwners = { work: "ai", review: "ai", approval: "ai", conflict: "ai" };

function facts(owners: Partial<StepOwners>, over: Partial<CardFacts> = {}, taken = false): CardFacts {
  const o = { ...AI, ...owners };
  return {
    cardId: "c", projectId: "p", status: "review", archived: false, round: 1, commit: SHA,
    holds: { taken, question: null, bounceCap: false, deferredUntil: null, blocked: false, openSteps: false },
    policy: { owners: o, dispatchOn: true, checksDeclared: true, reviewRequired: o.review !== "person", mergeApproved: o.approval === "ai" },
    turn: known("none"), machine: known({ block: null }), quota: known({ spentUntil: null }),
    branch: known({ exists: true, onMain: false }), pr: known({ state: "open", conflicting: false, behind: false }),
    checks: known({ state: "pass", commit: SHA, attempt: 1 }), review: known({ state: "none", commit: null }),
    land: known("idle"),
    ...over,
  };
}
const next = (f: CardFacts) => { const d = decide(f, 0); return d.kind === "act" ? d.step : d.kind; };

describe("the next step follows the owners", () => {
  it("starts an agent only where the work is the AI's", () => {
    const todo = { status: "todo" as const, commit: null };
    expect(next(facts({}, todo))).toBe("start_agent");
    expect(next(facts({ work: "ai_ask" }, todo))).toBe("start_agent");
    expect(next(facts({ work: "person" }, todo))).toBe("person");
  });

  it("changed mid-way from a person to the AI, the next pass starts the reviewer on the delivered commit", () => {
    expect(next(facts({ review: "person" }))).toBe("person");
    const d = decide(facts({ review: "ai" }), 0);
    expect(d).toMatchObject({ kind: "act", step: "review", commit: SHA });
  });

  it("waits for the person where approval or conflict are theirs", () => {
    const cleared = { review: known({ state: "pass" as const, commit: SHA }) };
    expect(next(facts({}, cleared))).toBe("merge");
    expect(next(facts({ approval: "person" }, cleared))).toBe("person");
    expect(next(facts({ approval: "ai_ask" }, cleared))).toBe("person");
    const conflict = { pr: known({ state: "open" as const, conflicting: true, behind: false }) };
    expect(next(facts({}, conflict))).toBe("bounce");
    expect(next(facts({ conflict: "person" }, conflict))).toBe("person");
  });

  it("does nothing on a taken card, whatever its state", () => {
    for (const status of ["todo", "in_progress", "review"] as const) expect(next(facts({}, { status }, true))).toBe("person");
  });
});

describe("the migration", () => {
  it("keeps every card's auto-merge choice and accepts `ai_ask`", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, auto_merge_intent TEXT NOT NULL DEFAULT 'board' CHECK (auto_merge_intent IN ('board', 'yes', 'no')))");
    db.run("INSERT INTO tasks VALUES ('a', 'yes'), ('b', 'no'), ('c', 'board')");
    const sql = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261224040000-card-step-owners.sql"), "utf8");
    db.exec(sql);
    expect(db.query("SELECT id, auto_merge_intent AS v FROM tasks ORDER BY id").all()).toEqual([{ id: "a", v: "yes" }, { id: "b", v: "no" }, { id: "c", v: "board" }]);
    db.run("UPDATE tasks SET auto_merge_intent = 'ai_ask' WHERE id = 'c'");
    expect(() => db.run("UPDATE tasks SET auto_merge_intent = 'maybe' WHERE id = 'c'")).toThrow();
  });
});
