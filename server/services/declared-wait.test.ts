/**
 * The end of a report against the strip above the chat, on lines real chats wrote.
 * @covers OPENQ-11
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import { declaredDecision, declaresWait, reconcileDeclaredWait } from "./declared-wait";
import { askOpenQuestion, closeOpenQuestion, listOpenQuestions } from "./open-questions";

const REAL_REPORT = `**Esito:** 7 minuti attivi.

Non chiuderla: aspetta il sì sulla prossima mossa.

Prossima mossa (cura, da decidere): correggo i 15 e2e in una PR? (consigliata: sì)`;

describe("declaredDecision", () => {
  test("the line of 23/12 becomes a question with its pick", () => {
    expect(declaredDecision(REAL_REPORT)).toEqual({
      question: "correggo i 15 e2e in una PR?",
      options: [{ label: "Sì", recommended: true }, { label: "No" }],
    });
  });

  test.each([
    ["**Prossima mossa (rilascio, da decidere): pubblico?** (consigliata: no, prima la misura)", "pubblico?", { label: "No", recommended: true, description: "prima la misura" }],
    ["**Prossima mossa** (cura, da decidere): lancio? Consigliata: sì.", "lancio?", { label: "Sì", recommended: true }],
    ["Prossima mossa (da decidere): unisco la #12? (consigliata: seguire la CI)", "unisco la #12?", { label: "seguire la CI", recommended: true }],
    ["Next move (release, to decide): ship it? (recommended: yes)", "ship it?", { label: "Yes", recommended: true }],
  ])("%s", (line, question, pick) => {
    const got = declaredDecision(line)!;
    expect(got.question).toBe(question);
    expect(got.options.find((o) => o.recommended)).toEqual(pick);
  });

  test("nothing for the person, a move already done, a line in a code block: no question", () => {
    expect(declaredDecision("Prossima mossa (seguito, da decidere): nessuna scelta per te, la verifica la lancio io.")).toBeNull();
    expect(declaredDecision("Prossima mossa (cura, fatta): corretto il test.")).toBeNull();
    expect(declaredDecision("```\nProssima mossa (cura, da decidere): x? (consigliata: sì)\n```")).toBeNull();
  });
});

test("declaresWait reads the person's choice, not other waits nor quotes", () => {
  for (const t of ["Non chiuderla: aspetta la tua risposta, la coda.", "aspetta il tuo sì per la coda", "**Da decidere**\n1. x", "I am waiting for your answer."]) expect(declaresWait(t)).toBe(true);
  for (const t of ["Non chiuderla: aspetta la CI.", "Scrive «aspetta il tuo sì» a tutti.", "aspetta il silenzio", "Niente da decidere."]) expect(declaresWait(t)).toBe(false);
});

describe("reconcileDeclaredWait", () => {
  let db: Database;
  const turn = (report: string, byPerson = false, startedAtMs = Date.now() + 1000) =>
    reconcileDeclaredWait(db, { topicId: "t1", report, byPerson, startedAtMs });
  const open = () => listOpenQuestions(db, "t1").map((q) => q.question);

  beforeEach(() => {
    db = new Database(":memory:");
    db.run(readFileSync(join(import.meta.dir, "..", "db", "migrations", "20261217105259-open-questions.sql"), "utf-8"));
  });

  test("pinned once, kept by the same line, replaced by a newer one", () => {
    expect(turn(REAL_REPORT)).toEqual({ changed: true, askAgent: false });
    expect(turn(REAL_REPORT)).toEqual({ changed: false, askAgent: false });
    turn("Prossima mossa (rilascio, da decidere): pubblico? (consigliata: sì)");
    expect(open()).toEqual(["pubblico?"]);
  });

  test("a machine's turn leaves it, the person's own words withdraw it", () => {
    turn(REAL_REPORT);
    turn("La CI è verde.");
    expect(open()).toHaveLength(1);
    expect(turn("Fatto, corretti tutti.", true).changed).toBe(true);
    expect(open()).toEqual([]);
  });

  test("the agent's own question wins over the line of the same turn, and is never withdrawn here", () => {
    turn(REAL_REPORT);
    askOpenQuestion(db, { topicId: "t1", question: "Correggo i 15 test?", options: [] });
    turn(REAL_REPORT, true, Date.now() - 1000);
    expect(open()).toEqual(["Correggo i 15 test?"]);
    turn("Fatto.", true);
    expect(open()).toEqual(["Correggo i 15 test?"]);
  });

  test("a wait with no readable question goes back to the agent only when nothing is pinned", () => {
    expect(turn("Non chiuderla: aspetta la tua risposta.").askAgent).toBe(true);
    const q = askOpenQuestion(db, { topicId: "t1", question: "Quale?", options: [] });
    expect(turn("Non chiuderla: aspetta la tua risposta.").askAgent).toBe(false);
    closeOpenQuestion(db, "t1", q.id, "answered");
    expect(turn("Tutto fatto.").askAgent).toBe(false);
  });
});
