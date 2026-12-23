/**
 * The count of cards that reached `done` on their own, on a database built from
 * the production schema (migrations) with rows shaped as the board writes them:
 * a card nobody touched, a card a chat moved, a card whose signature is missing.
 *
 * @covers KANBAN-AUTONOMY-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../server/db";
import { formatStatusEvent } from "../shared/board-base";
import { autoLandedNote } from "../shared/person-copy";
import { cardAutonomy } from "../server/services/card-autonomy";
import { window } from "./card-autonomy";

const dir = mkdtempSync(join(tmpdir(), "card-autonomy-"));
const dbPath = join(dir, "topics.db");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The production schema, from the same migrations the server runs, built once and copied per test. */
const template = join(dir, "template.db");
{
  const db = new Database(template, { create: true });
  runMigrations(db, join(import.meta.dir, ".."));
  db.close();
}

let seq = 0;
const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;

type Row = [author: string, kind: "status" | "service" | "comment" | "delivery", content: string];
const move = (author: string, from: string, to: string, reason?: string): Row => [author, "status", formatStatusEvent(from, to, reason)];
const note = (content: string): Row => ["system", "service", content];

const DEPART = move("dispatcher", "todo", "in_progress");
const DELIVER: Row[] = [["agent:w", "delivery", "done, ripasso a orario and conflitto are just words here"], move("agent:w", "in_progress", "review")];
/** The clock reviews, the auto-land merges. */
const AUTO_LAND: Row[] = [
  note("Ripasso a orario su `abcdef12`: verde."),
  note(autoLandedNote()),
  note("Land accodato: la card si chiude solo quando il merge è CONFERMATO su main."),
  note("Mergiato su main (commit abcdef12)."),
  move("system", "review", "done", "landed: the code is on main (abcdef12)"),
];

function board(cards: Record<string, { rows: Row[]; parent?: string; completed?: string; attempts?: number; doneActor?: string }>): Database {
  copyFileSync(template, dbPath);
  const db = new Database(dbPath);
  db.run("PRAGMA foreign_keys = OFF");
  for (const id of ["w", "other-chat"]) {
    db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?1, ?1, ?1, ?2, ?3, ?3)", [id, `key-${id}`, at(0)]);
  }
  for (const [id, c] of Object.entries(cards)) {
    db.run(
      `INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, completed_at, parent_task_id, assigned_topic_id, done_actor, dispatch_attempts)
       VALUES (?1, 'p', ?1, 'done', ?2, ?2, ?3, ?4, 'w', ?5, ?6)`,
      [id, at(0), c.completed ?? at(59), c.parent ?? null, c.doneActor ?? null, c.attempts ?? 0],
    );
    c.rows.forEach(([author, kind, content], i) => {
      db.run("INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)", [`c${seq++}`, id, author, content, at(i + 1), kind]);
    });
  }
  return db;
}

const RANGE = { from: "2026-12-16T00:00:00.000Z", to: "2026-12-24T00:00:00.000Z" };
const run = (db: Database) => cardAutonomy(db, RANGE);
const outcomes = (db: Database) => Object.fromEntries(run(db).cards.map((c) => [c.id, c.outcome]));

describe("cardAutonomy", () => {
  test("a card nobody touched runs alone, with or without the clock review", () => {
    const db = board({
      reviewed: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] },
      silent: { rows: [DEPART, ...DELIVER, move("system", "review", "done", "recurring report with no question")] },
    });
    const r = run(db);
    expect(r.totals).toEqual({ total: 2, alone: 2, aloneNoReview: 1, aloneClockReview: 1, unattributed: 0, touched: 0 });
    expect(r.boards).toEqual([{ projectId: "p", ...r.totals }]);
    expect(r.cards.find((c) => c.id === "reviewed")!.transitions.map((t) => t.actor)).toEqual(["engine", "engine", "engine"]);
    db.close();
  });

  test("a chat or a person is named at the step they took, with its class", () => {
    const db = board({
      chat: { rows: [DEPART, ...DELIVER, move("agent:other-chat", "review", "todo"), DEPART, ...DELIVER, ...AUTO_LAND] },
      person: { rows: [DEPART, ...DELIVER, move("user", "review", "done")], doneActor: "human" },
      hand: { rows: [DEPART, move("agent:coordinator", "in_progress", "done")] },
    });
    const r = run(db);
    expect(r.totals.touched).toBe(3);
    expect(r.classes.sent_back.chat).toBe(1);
    expect(r.classes.approval.person).toBe(1);
    expect(r.classes.manual_close.chat).toBe(1);
    db.close();
  });

  test("a missing signature is never counted as running alone", () => {
    const db = board({
      // Merged with no auto-land note and no clock review: somebody asked, no row says who.
      unsignedLand: { rows: [DEPART, ...DELIVER, note("Mergiato su main (commit abcdef12)."), move("system", "review", "done", "landed: the code is on main")] },
      unsignedMove: { rows: [DEPART, move("agent:unknown", "in_progress", "todo"), DEPART, ...DELIVER, ...AUTO_LAND] },
      noHistory: { rows: [], attempts: 1 },
    });
    expect(outcomes(db)).toEqual({ unsignedLand: "unattributed", unsignedMove: "unattributed", noHistory: "unattributed" });
    expect(run(db).totals.alone).toBe(0);
    db.close();
  });

  test("words typed into the card's own session count, the machine's do not", () => {
    const db = board({ a: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] } });
    const say = (blocks: string | null, person: string | null) =>
      db.run("INSERT INTO messages (id, session_key, role, content, blocks, timestamp, author_person_id) VALUES (?, 'key-w', 'user', 'x', ?, ?, ?)", [`m${seq++}`, blocks, at(2), person]);
    say('[{"kind":"dispatched-envelope"}]', "owner");
    expect(outcomes(db)).toEqual({ a: "alone" });
    say(null, null);
    expect(outcomes(db)).toEqual({ a: "unattributed" });
    say(null, "owner");
    expect(outcomes(db)).toEqual({ a: "touched" });
    db.close();
  });

  test("the funnel says what was left out: subtasks, never dispatched, outside the window", () => {
    const db = board({
      counted: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] },
      sub: { rows: [DEPART], parent: "counted" },
      manual: { rows: [move("user", "todo", "done")] },
      old: { rows: [DEPART], completed: "2026-12-01T00:00:00.000Z" },
    });
    expect(run(db).funnel).toEqual({ closed: 3, subtasks: 1, neverDispatched: 1, counted: 1 });
    db.close();
  });

  test("the script exits 0 and leaves the database byte for byte as it was", () => {
    board({ a: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] } }).close();
    const hash = () => createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    const before = hash();
    const res = Bun.spawnSync([process.execPath, join(import.meta.dir, "card-autonomy.ts"),
      "--db", dbPath, "--from", "2026-12-16", "--to", "2026-12-23"]);
    expect(res.stderr.toString()).toBe("");
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString()).toContain("da sole 1 (nessun intervento 0, sola revisione a orario 1)");
    expect(hash()).toBe(before);
  });

  test("both days of the window are included, and a bad day is refused", () => {
    expect(window("2026-12-16", "2026-12-23", 0)).toEqual(RANGE);
    expect(() => window("16/12", undefined, 0)).toThrow("YYYY-MM-DD");
  });
});
