/**
 * The round-causes probe gives each round after the first one cause, read from
 * the thread the server itself writes, and counts a delivery red on the fast
 * gates only on the commit that was delivered.
 *
 * The notes are built with the server's own writers, so a rewording there turns
 * this red instead of turning the table into "unknown".
 *
 * @covers KANBAN-ROUND-CAUSES-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { formatStatusEvent } from "../shared/board";
import { nodePreReviewRedMessage, redBounceMessage } from "../server/services/red-bounce";
import { formatChecksComment, formatChecksThreadSummary, type CheckRun } from "../server/services/review-checks";
import { cardRounds, failedStep, render, roundStats, type ThreadRow } from "./card-round-causes";

const status = (from: string, to: string, author = "system", reason?: string): ThreadRow =>
  ({ author, kind: "status", origin: author === "system" ? "system" : "api", content: formatStatusEvent(from, to, reason) });
const system = (content: string): ThreadRow => ({ author: "system", kind: "comment", origin: null, content });
const start = status("todo", "in_progress");

const run = (name: string, tail = ""): CheckRun => ({ name, cmd: `bun run ${name}`, ok: false, code: 1, ms: 10, timedOut: false, tail });
const bloat = run("gates:fast", 'error: script "check:bloat" exited with code 1');

const rounds = (...rows: ThreadRow[]) => cardRounds(rows).causes;

describe("cardRounds", () => {
  test("one round has no cause", () => {
    expect(cardRounds([start, status("in_progress", "review")])).toMatchObject({ rounds: 1, causes: [] });
  });

  test("a red gate and a red test are told apart, from each shape of note", () => {
    const again = [status("in_progress", "todo"), start];
    expect(rounds(start, system(formatChecksThreadSummary([bloat])), ...again)).toEqual(["gate"]);
    expect(rounds(start, system(redBounceMessage(1, formatChecksComment([bloat]))), ...again)).toEqual(["gate"]);
    expect(rounds(start, system(nodePreReviewRedMessage(1, formatChecksComment([run("unit-ci")]))), ...again)).toEqual(["test"]);
    expect(cardRounds([start, system(redBounceMessage(1, formatChecksComment([bloat])))]).steps).toEqual(["check:bloat"]);
  });

  test("a send-back out of review by a reviewer or a person is a review", () => {
    expect(rounds(start, status("in_progress", "review"), status("review", "in_progress", "user"))).toEqual(["review"]);
  });

  test("a restart is a restart, unless something about the work happened in the same round", () => {
    const restart = system("Server ripartito a metà turno: riprendo la stessa sessione, nessun tentativo consumato.");
    expect(rounds(start, restart, start)).toEqual(["restart"]);
    expect(rounds(start, system(formatChecksThreadSummary([bloat])), restart, start)).toEqual(["gate"]);
  });

  test("a red that went green inside the round is not the cause of the next one", () => {
    expect(rounds(start, system(formatChecksThreadSummary([bloat])), system("Checks pre-review verdi."), system("Spostata da A a B: A non dà segni di vita da 9 minuti."), start)).toEqual(["restart"]);
  });

  test("a conflict is read from the status reason, and 'nessun conflitto' is not one", () => {
    expect(rounds(start, status("in_progress", "review"), status("review", "in_progress", "system", "il land ha fatto conflitto con main"))).toEqual(["conflict"]);
    expect(rounds(start, system("fusione pulita, nessun conflitto"), start)).toEqual(["unknown"]);
  });
});

describe("roundStats", () => {
  test("counts the closed cards, and a red delivery only on the delivered commit", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, created_at TEXT, completed_at TEXT, delivery_commit TEXT, checks_state TEXT, checks_commit TEXT, checks_json TEXT)");
    db.run("CREATE TABLE task_comments (task_id TEXT, author TEXT, kind TEXT, origin TEXT, content TEXT, created_at TEXT)");
    const card = (id: string, rows: ThreadRow[], checked: string) => {
      db.run("INSERT INTO tasks VALUES (?, 'p', 'done', '2026-01-01', '2026-01-02', 'abcdef1234', 'fail', ?, ?)", [id, checked, JSON.stringify([bloat])]);
      for (const r of rows) db.run("INSERT INTO task_comments VALUES (?, ?, ?, ?, ?, '2026-01-01')", [id, r.author, r.kind, r.origin, r.content]);
    };
    card("first", [start], "0000000");
    card("twice", [start, status("in_progress", "review"), status("review", "in_progress", "user")], "abcdef1");
    card("never-worked", [], "abcdef1");
    const s = roundStats(db, { limit: 100 });
    expect(s).toMatchObject({ cards: 2, firstPass: 1, meanRounds: 1.5, deliveredRedOnFastGates: ["twice"] });
    expect(s.byCause.review).toEqual({ rounds: 1, cards: 1 });
    expect(render(s)).toContain("al primo giro 1 (50%)");
    expect(roundStats(db, { limit: 100, createdAfter: "2026-06-01" }).cards).toBe(0);
  });

  test("the failing step is read from bun's own line", () => {
    expect(failedStep('error: script "check:comment-language" exited with code 1')).toBe("check:comment-language");
  });
});
