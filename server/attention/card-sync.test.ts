/**
 * A card is announced as waiting for a person by the ONE rule, not by its column.
 *
 * `card-sync` reads the card back after every method that can move it and
 * hands the store its state. What counts as «waits for a person» is
 * `waitOnPerson` (shared/waits-on-person.ts): a review a scheduled reviewer
 * still holds, and a park whose cause is a machine, are not announced.
 * @covers HOLD-30
 * @covers MUTE-03
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { configureAttentionStore, getAttention, resetAttentionStore } from "./store";
import { taskSubject } from "../../shared/attention";
import { createTaskService } from "../services/tasks";
import { freshDb, setCiPhaseMode } from "../routes/tasks-test-support";
import { writeWorkflowRules } from "../services/board-workflow";

const PID = "board-1";
let db: Database;

beforeEach(() => {
  resetAttentionStore();
  configureAttentionStore({ db: () => null, broadcast: () => {}, recordRow: () => null, sendPush: () => {}, graceMs: 60_000 });
  db = freshDb();
  setCiPhaseMode(db, "off");
});
afterEach(() => { resetAttentionStore(); });

function card(status: "review" | "backlog", over: Record<string, string> = {}) {
  const svc = createTaskService(db, {});
  const t = svc.create({ projectId: PID, text: "una card" });
  const cols = Object.keys(over).map((k) => `${k} = ?`).join(", ");
  db.query(`UPDATE tasks SET status = ?${cols ? `, ${cols}` : ""} WHERE id = ?`).run(status, ...Object.values(over), t.id);
  // Any method that moves a card re-reads it: a rename is the lightest one.
  svc.update({ taskId: t.id, actor: "human", by: "test", projectId: PID, patch: { text: "una card (letta)" } });
  return { id: t.id, svc };
}
const stateOf = (id: string) => getAttention(taskSubject(id));
const reviewerOn = () => writeWorkflowRules(db, PID, { scheduledReviewMinutes: 60 }, new Date().toISOString());

describe("what the attention store announces for a card", () => {
  it("announces a review when no reviewer is on its board", () => {
    const { id } = card("review", { review_at: new Date().toISOString() });
    expect(stateOf(id)).toMatchObject({ state: "needs-you" });
  });

  it("does not announce a fresh review a scheduled reviewer is looking after", () => {
    reviewerOn();
    const { id } = card("review", { review_at: new Date().toISOString() });
    expect(stateOf(id).state).not.toBe("needs-you");
  });

  it("announces a review once it went past twice the interval with no pass", () => {
    reviewerOn();
    const { id } = card("review", { review_at: new Date(Date.now() - 3 * 3_600_000).toISOString() });
    expect(stateOf(id)).toMatchObject({ state: "needs-you" });
  });

  it("announces a review that carries a question of a declared class, reviewer or not", () => {
    reviewerOn();
    const { id } = card("review", { review_at: new Date().toISOString(), human_ask: "Il colore va bene?", human_ask_class: "visual" });
    expect(stateOf(id).state).toBe("needs-you");
  });

  it("announces a review the moment a comment turns it into a question", () => {
    reviewerOn();
    const { id, svc } = card("review", { review_at: new Date().toISOString() });
    expect(stateOf(id).state).not.toBe("needs-you");
    svc.addComment({ taskId: id, author: "agent:abcdef12", content: "Which colour?", questionOptions: ["Red", "Blue"] });
    expect(stateOf(id).state).toBe("needs-you");
  });

  it("a card of a muted project is written and never announced", () => {
    const announced: string[] = [];
    resetAttentionStore();
    configureAttentionStore({ db: () => null, broadcast: (f) => { if ("announce" in f && f.announce) announced.push(f.type); }, recordRow: () => null, sendPush: () => {}, graceMs: 60_000 });
    db.exec("CREATE TABLE IF NOT EXISTS ui_state (key TEXT PRIMARY KEY, value TEXT)");
    const mute = (folders: string[]) => db.query("INSERT OR REPLACE INTO ui_state (key, value) VALUES ('settings', ?)").run(JSON.stringify({ mutedProjects: folders }));
    const folder = "/work/quiet";
    db.query("INSERT OR IGNORE INTO projects (id, path) VALUES (?, ?)").run(PID, folder);
    db.query("UPDATE projects SET path = ? WHERE id = ?").run(folder, PID);
    mute([folder]);
    const { id } = card("review", { review_at: new Date().toISOString() });
    expect(stateOf(id)).toMatchObject({ state: "needs-you" });
    expect(announced).toEqual([]);
    mute(["/work/other"]);
    card("review", { review_at: new Date().toISOString() });
    expect(announced).toHaveLength(1);
  });

  it("writing a comment never loads the thread", () => {
    const { id, svc } = card("review", { review_at: new Date().toISOString() });
    for (let i = 0; i < 50; i++) svc.addComment({ taskId: id, author: "agent:abcdef12", content: `step ${i}` });
    let whole = 0;
    const get = svc.get;
    svc.get = (...args) => { whole++; return get(...args); };
    svc.addComment({ taskId: id, author: "agent:abcdef12", content: "one more step" });
    expect(whole).toBe(0);
    expect(stateOf(id).state).toBe("needs-you");
  });

  it("leaves no read open: an open one locks every later write of the server out", () => {
    const { id, svc } = card("review", { review_at: new Date().toISOString() });
    for (const content of ["first", "second", "third"]) svc.addComment({ taskId: id, author: "agent:abcdef12", content });
    // SQLite refuses to vacuum while a statement is still in progress.
    expect(() => db.run("VACUUM")).not.toThrow();
  });

  it("finds the question behind a tail of service lines longer than one read", () => {
    const pushed: unknown[] = [];
    configureAttentionStore({ db: () => null, broadcast: () => {}, recordRow: () => null, sendPush: (push) => { pushed.push(push); }, graceMs: 60_000 });
    const svc = createTaskService(db, {});
    const { id } = svc.create({ projectId: PID, text: "una card" });
    svc.addComment({ taskId: id, author: "agent:abcdef12", content: "Which colour?", questionOptions: ["Red", "Blue"] });
    for (let i = 0; i < 45; i++) svc.addComment({ taskId: id, author: "system", content: `line ${i}` });
    db.query("UPDATE task_comments SET kind = 'service' WHERE task_id = ? AND author = 'system'").run(id);
    db.query("UPDATE tasks SET status = 'review', review_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    svc.update({ taskId: id, actor: "human", by: "test", projectId: PID, patch: { text: "una card (letta)" } });
    expect(JSON.stringify(pushed)).toContain("answer:Blue");
  });

  it("does not announce a card parked for a machine or setup cause", () => {
    const failed = card("backlog", { dispatch_state: "failed", dispatch_error: "CLI exited 1" });
    const blocked = card("backlog", { dispatch_state: "blocked", dispatch_error: "no worktree" });
    expect(stateOf(failed.id).state).not.toBe("needs-you");
    expect(stateOf(blocked.id).state).not.toBe("needs-you");
  });

  it("announces a card parked because the wait on somebody ran out", () => {
    const { id } = card("backlog", { dispatch_state: "waited_out", dispatch_error: "nobody answered" });
    expect(stateOf(id)).toMatchObject({ state: "needs-you" });
  });
});
