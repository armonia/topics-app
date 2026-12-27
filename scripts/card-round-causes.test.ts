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
import { conflictInstructions } from "../server/services/conflict-step";
import { githubRedMessage } from "../server/services/node-review-gate";
import { nodePreReviewRedMessage, redBounceMessage } from "../server/services/red-bounce";
import { formatChecksComment, formatChecksThreadSummary, type CheckRun } from "../server/services/review-checks";
import { workRefReason } from "../server/services/work-ref-gate";
import { cardRounds, failedStep, render, roundStats, type ThreadRow } from "./card-round-causes";

const status = (from: string, to: string, author = "system", reason?: string): ThreadRow =>
  ({ author, kind: "status", origin: author === "system" ? "system" : "api", content: formatStatusEvent(from, to, reason) });
const system = (content: string): ThreadRow => ({ author: "system", kind: "comment", origin: null, content });
const start = status("todo", "in_progress");

const run = (name: string, tail = ""): CheckRun => ({ name, cmd: `bun run ${name}`, ok: false, code: 1, ms: 10, timedOut: false, tail });
const bloat = run("gates:fast", 'error: script "check:bloat" exited with code 1');

const rounds = (...rows: ThreadRow[]) => cardRounds(rows).causes;
const delivery = status("in_progress", "review");
const sendBack = status("review", "in_progress", "user");
const requeue = [status("in_progress", "todo"), status("todo", "in_progress")];
const githubRed = (...failed: string[]) =>
  system(nodePreReviewRedMessage(1, githubRedMessage("abcdef1234", { state: "red", failed, url: null })));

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

  test("a send-back that goes through the queue counts one round", () => {
    expect(cardRounds([start, delivery, sendBack, ...requeue])).toMatchObject({ rounds: 2, entries: 3, causes: ["review"] });
    expect(cardRounds([start, delivery, sendBack, ...requeue, delivery, sendBack, ...requeue])).toMatchObject({ rounds: 3, entries: 5 });
  });

  test("a reason written on the second leg names the round of the first", () => {
    const back = status("review", "in_progress");
    expect(cardRounds([start, delivery, back, system("il land ha fatto conflitto con main"), ...requeue]))
      .toMatchObject({ rounds: 2, causes: ["conflict"], unexplained: [] });
  });

  test("a return to work with no delivery before it is not a round", () => {
    const restart = system("Server ripartito a metà turno: riprendo la stessa sessione, nessun tentativo consumato.");
    expect(cardRounds([start, restart, ...requeue])).toMatchObject({ rounds: 1, entries: 2, causes: [] });
    expect(rounds(start, delivery, restart, start)).toEqual(["restart"]);
    expect(rounds(start, system(formatChecksThreadSummary([bloat])), restart, start)).toEqual(["gate"]);
  });

  test("a red with no check name is divided by the CI jobs its note names, shards folded", () => {
    const jobs = (row: ThreadRow) => cardRounds([start, row, ...requeue]).redJobs;
    expect(jobs(githubRed("unit (1)", "unit (2)"))).toEqual(["unit"]);
    expect(jobs(githubRed("unit (1)", "gates"))).toEqual(["gates+unit"]);
    expect(jobs(githubRed("gates"))).toEqual(["gates"]);
    expect(jobs(system(redBounceMessage(1, "comando e log sono nei check della card.")))).toEqual([""]);
  });

  test("a missing requirement line and a conflict inside a red note are not an unnamed red", () => {
    const refused = (why: string) => system(nodePreReviewRedMessage(1, why));
    const workRef = refused(workRefReason("no Req: or Change: trailer"));
    const conflict = refused(conflictInstructions({ files: ["a.ts"], who: [], newBranch: null, node: true }));
    expect(cardRounds([start, workRef, ...requeue])).toMatchObject({ causes: ["work-ref"], redJobs: [] });
    expect(cardRounds([start, conflict, ...requeue])).toMatchObject({ causes: ["conflict"], redJobs: [] });
    // The log of a named check may quote the same words: the check keeps its name.
    const quoting = formatChecksComment([run("gates:fast", "conflitto con main (spec-flow D24")]);
    expect(rounds(start, system(redBounceMessage(1, quoting)), ...requeue)).toEqual(["gate"]);
  });

  test("a later note that names no check keeps the red that did", () => {
    const bare = system(redBounceMessage(1, "comando e log sono nei check della card."));
    expect(rounds(start, system(formatChecksThreadSummary([bloat])), bare, ...requeue)).toEqual(["gate"]);
  });

  test("the send-back after a red main stays a red main", () => {
    const bounce = system(redBounceMessage(1, "CI rossa") + "\n\nIl compito è un commit di correzione SOPRA main sul passo rosso.");
    expect(rounds(start, delivery, status("review", "done"), bounce, status("done", "todo"), start)).toEqual(["main-ci"]);
  });

  test("a red that went green inside the round is not the cause of the next one", () => {
    expect(rounds(start, system(formatChecksThreadSummary([bloat])), system("Checks pre-review verdi."), delivery, system("Spostata da A a B: A non dà segni di vita da 9 minuti."), start)).toEqual(["restart"]);
  });

  test("a conflict is read from the status reason, and 'nessun conflitto' is not one", () => {
    expect(rounds(start, status("in_progress", "review"), status("review", "in_progress", "system", "il land ha fatto conflitto con main"))).toEqual(["conflict"]);
    expect(rounds(start, delivery, system("fusione pulita, nessun conflitto"), start)).toEqual(["unknown"]);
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
    card("ci", [start, githubRed("unit (1)", "gates"), ...requeue], "abcdef1");
    expect(render(roundStats(db, { limit: 100 }))).toContain("| check rosso in CI, job gates+unit | 1 | 50% | 1 |");
    expect(roundStats(db, { limit: 100, createdAfter: "2026-06-01" }).cards).toBe(0);
  });

  test("the failing step is read from bun's own line", () => {
    expect(failedStep('error: script "check:comment-language" exited with code 1')).toBe("check:comment-language");
  });
});
