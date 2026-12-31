/**
 * @covers KANBAN-REVIEW-OPTIONS-01
 */
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { parseTaskPatch } from "../routes/task-patch";
import { createTaskService } from "./tasks";
import { commentAskRefusal, sentenceRefusal, storeCommentAsk, writeAskFields } from "./tasks/ask-fields";
import { freshDb, PID } from "./tasks-test-db";

const noPreview = () => ({ ok: false as const, reason: "no preview here" });
const ASK = "Merge without the check, or fix the payment first?";
const FIELDS = {
  humanAskShort: "Unisco senza il controllo, o prima sistemi il pagamento?",
  humanAskYes: "La modifica entra subito, senza il controllo automatico.",
  humanAskOptions: ["Unisci senza il controllo (consigliata)", "Sistemo il pagamento, poi riprova"],
};

let db: Database;
beforeEach(() => {
  db = freshDb();
  db.run("INSERT INTO topics (id) VALUES ('topic-worker')");
});

function delivered(patch: Record<string, unknown>) {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "worked card", status: "todo", createdBy: "agent:api", priority: 1, description: "bar" });
  db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'topic-worker', dispatch_state = 'working' WHERE id = ?", [t.id]);
  const card = svc.update({ taskId: t.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { status: "review", summary: "done", ...patch } });
  return { svc, card, read: () => svc.get(t.id, { projectId: PID })!.task };
}

test("a sentence holds nothing only an agent reads, and the refusal says which form and rewrites it", () => {
  const refused: Array<[string, string]> = [
    ["Unisco la #437?", "a card or pull request number"], ["Merge PR 6784?", "a card or pull request number"],
    ["Torno alla versione 9f86d08?", "a hash or an id"], ["Chiudo 41a102b6-d117-4215-8efc-af7718e31f7b?", "a hash or an id"],
    ["Cancello /srv/copie?", "a file path"], ["Cancello «~/backup»?", "a file path"],
    ["Cambio permissions.ts?", "a code file name"], ["Tolgo tsconfig.e2e.json?", "a code file name"],
    ["Lancio `bun test`?", "a command in backticks"],
  ];
  for (const [text, form] of refused) {
    const said = sentenceRefusal(text, 90);
    expect(said, text).toContain(`holds ${form}`);
    expect(said, text).toContain("rather than");
  }
  for (const text of ["Lo faccio entro il 28/12?", "Aggiorno a macOS 27.3.1?", "Pubblico su zenocms.io?", "Mando mail e/o messaggio?", "Passo a Node.js 24?", "Spendo 120000 euro?"]) {
    expect(sentenceRefusal(text, 90), text).toBeNull();
  }
  expect(sentenceRefusal("x".repeat(91), 90)).toContain("at most 90 characters, got 91");
  expect(sentenceRefusal("due\nrighe", 90)).toContain("one line");
});

test("what a question for a person needs depends on its kind", () => {
  const fields = (patch: Record<string, unknown>) => {
    const parsed = parseTaskPatch({ status: "review", summary: "done", human_ask: ASK, human_ask_class: "money", ...patch }, "agent", noPreview);
    return parsed.ok ? [] : parsed.errors.map((e) => e.field);
  };
  const short = "Unisco senza il controllo?", yes = "La modifica entra subito.", options = ["Sì (consigliata)", "No"];
  expect(fields({})).toEqual(["human_ask_short", "human_ask_yes", "human_ask_options"]);
  expect(fields({ human_ask_short: short, human_ask_yes: yes, human_ask_options: options })).toEqual([]);
  for (const human_ask_kind of ["open", "password", "phone", "hands", "news"]) {
    expect(fields({ human_ask_short: short, human_ask_kind }), human_ask_kind).toEqual([]);
    expect(fields({ human_ask_short: short, human_ask_kind, human_ask_yes: yes }), human_ask_kind).toEqual(["human_ask_yes"]);
  }
  expect(fields({ human_ask_short: short, human_ask_kind: "news", human_ask_options: options })).toEqual(["human_ask_options"]);
  expect(fields({ human_ask_short: short, human_ask_kind: "maybe" })).toEqual(["human_ask_kind"]);
  expect(fields({ human_ask_short: short, human_ask_yes: yes, human_ask_options: ["Sì"] })).toEqual(["human_ask_options"]);
  // A technical one goes back to an agent: nobody is asked to press anything. A person writing is not held to it.
  expect(parseTaskPatch({ human_ask: "Which port does the bench use?", human_ask_class: "technical" }, "agent", noPreview).ok).toBe(true);
  expect(parseTaskPatch({ humanAsk: ASK, humanAskClass: "money" }, "human", noPreview).ok).toBe(true);
  expect(parseTaskPatch({ humanAskShort: short }, "agent", noPreview).ok).toBe(false);
});

test("a delivery keeps the fields of its question, and another question drops them all", () => {
  const { svc, card, read } = delivered({ humanAsk: ASK, ...FIELDS });
  expect(read()).toMatchObject({ ...FIELDS, humanAskKind: "choice", humanAskBy: "worker" });
  // A writer that knows nothing of the column: the fields are not drawn under its question.
  db.run("UPDATE tasks SET human_ask = 'Something else?' WHERE id = ?", [card.id]);
  expect(read().humanAskShort).toBeUndefined();
  expect(read().humanAskOptions).toBeUndefined();
  svc.update({ taskId: card.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { humanAsk: "Another question?" } });
  const again = svc.update({ taskId: card.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { humanAsk: ASK } });
  expect(again.humanAskShort, "the same words asked again without fields").toBeUndefined();
});

test("an open card is filled in without being moved, answered or commented", () => {
  const { svc, card, read } = delivered({ humanAsk: ASK });
  const state = () => db.prepare("SELECT status, dispatch_state, human_ask, updated_at FROM tasks WHERE id = ?").get(card.id);
  const comments = () => (db.prepare("SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ?").get(card.id) as { n: number }).n;
  const before = state(), said = comments();
  const body = { human_ask_short: FIELDS.humanAskShort, human_ask_yes: FIELDS.humanAskYes, human_ask_options: FIELDS.humanAskOptions };
  expect(writeAskFields(db, card.id, { ...body, human_ask: "What it said yesterday?" }, "agent")).toMatchObject({ ok: false, status: 409, code: "ask_changed" });
  expect(writeAskFields(db, card.id, { human_ask: ASK, human_ask_short: "Unisco la #437?" }, "agent")).toMatchObject({ ok: false, status: 400, code: "ask_incomplete" });
  expect(writeAskFields(db, card.id, { ...body, human_ask: ASK }, "agent")).toEqual({ ok: true });
  expect(read()).toMatchObject({ ...FIELDS, humanAskKind: "choice", humanAskBy: "agent" });
  expect(state()).toEqual(before);
  expect(comments()).toBe(said);
  // A field this call does not send stays.
  expect(writeAskFields(db, card.id, { human_ask: ASK, human_ask_topic: "ci" }, "user")).toEqual({ ok: true });
  expect(svc.get(card.id, { projectId: PID })!.task).toMatchObject({ humanAskShort: FIELDS.humanAskShort, humanAskTopic: "ci", humanAskBy: "user" });
});

test("a comment a person must read that ends by asking carries the same fields, kept on the card", () => {
  for (const content of ["Do I send it?", "Lo mando?**", "Unisco (consigliato: sì)?)"]) expect(commentAskRefusal({ content, forPerson: true }), content).toContain("human_ask_short");
  expect(commentAskRefusal({ content: "Do I send it?" }), "a note between agents").toBeNull();
  expect(commentAskRefusal({ content: "I asked «ready?» and it was.", forPerson: true }), "an answer").toBeNull();
  const body = { content: "Do I send it?", options: ["Yes (recommended)", "No"], human_ask_short: "Mando la mail?", human_ask_yes: "La mail parte adesso." };
  expect(commentAskRefusal(body)).toBeNull();
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "worked card", status: "todo", createdBy: "agent:api", priority: 1, description: "bar" });
  svc.addComment({ taskId: t.id, author: "agent:api", content: "```question\nDo I send it?\n- Yes (recommended)\n- No\n```", projectId: PID });
  storeCommentAsk(db, t.id, body, "agent:api");
  // Only a card at work or in review reads its thread.
  db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [t.id]);
  expect(svc.get(t.id, { projectId: PID })!.task).toMatchObject({ humanAskShort: "Mando la mail?", humanAskOptions: ["Yes (recommended)", "No"], humanAskBy: "agent:api" });
});

test("every read of a card says who asked: an agent, or null for the server's own notice", () => {
  const { svc, card, read } = delivered({ humanAsk: ASK, humanAskClass: "money", ...FIELDS });
  const listed = () => svc.list({ scope: "project", projectId: PID }).find((t) => t.id === card.id)!;
  // The update's answer is what `task:updated` carries to the page.
  for (const seen of [card, read(), listed()]) expect(seen.humanAskAuthor).toBe("agent");
  // The launch ceiling's notice, as `card-spend-cap.ts` writes it.
  const noticed = svc.update({ taskId: card.id, actor: "human", by: "system", projectId: PID, patch: { status: "review", humanAsk: "The card reached its ceiling: run it again?", humanAskClass: "decision" } });
  for (const seen of [noticed, read(), listed()]) {
    expect(Object.keys(seen)).toContain("humanAskAuthor");
    expect(seen.humanAskAuthor).toBeNull();
  }
});
