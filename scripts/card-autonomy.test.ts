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
import { sample, window } from "./card-autonomy";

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

type Row = [author: string, kind: "status" | "service" | "comment" | "delivery", content: string, origin?: string];
const move = (author: string, from: string, to: string, reason?: string): Row => [author, "status", formatStatusEvent(from, to, reason)];
const note = (content: string): Row => ["system", "service", content];
/** A move made by a person in the interface. */
const ui = (from: string, to: string): Row => ["user", "status", formatStatusEvent(from, to), "interface"];
const api = (from: string, to: string): Row => ["user", "status", formatStatusEvent(from, to), "api"];
const QUEUED = note("Land accodato: la card si chiude solo quando il merge è CONFERMATO su main.");
const FAILED: Row = ["system", "comment", "⚠️ Land NON riuscito: main si è mosso."];
const LANDED: Row[] = [note("Mergiato su main (commit abcdef12)."), move("system", "review", "done", "landed: the code is on main")];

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

function board(cards: Record<string, { rows: Row[]; parent?: string; completed?: string; attempts?: number; doneActor?: string; landIntent?: string }>): Database {
  copyFileSync(template, dbPath);
  const db = new Database(dbPath);
  db.run("PRAGMA foreign_keys = OFF");
  for (const id of ["w", "other-chat"]) {
    db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?1, ?1, ?1, ?2, ?3, ?3)", [id, `key-${id}`, at(0)]);
  }
  for (const [id, c] of Object.entries(cards)) {
    db.run(
      `INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, completed_at, parent_task_id, assigned_topic_id, done_actor, dispatch_attempts, land_intent)
       VALUES (?1, 'p', ?1, 'done', ?2, ?2, ?3, ?4, 'w', ?5, ?6, ?7)`,
      [id, at(0), c.completed ?? at(59), c.parent ?? null, c.doneActor ?? null, c.attempts ?? 0, c.landIntent ?? null],
    );
    c.rows.forEach(([author, kind, content, origin], i) => {
      db.run("INSERT INTO task_comments (id, task_id, author, content, created_at, kind, origin) VALUES (?, ?, ?, ?, ?, ?, ?)", [`c${seq++}`, id, author, content, at(i + 1), kind, origin ?? null]);
    });
  }
  return db;
}

/** A user-role turn typed into the card's own session; a client keys its sends, so `sendKey` is set by default. */
function turn(db: Database, content: string, o: { blocks?: string | null; person?: string | null; sendKey?: string | null }): void {
  const id = `m${seq++}`;
  db.run(
    "INSERT INTO messages (id, session_key, role, content, blocks, timestamp, author_person_id, client_message_id) VALUES (?, 'key-w', 'user', ?, ?, ?, ?, ?)",
    [id, content, o.blocks ?? null, at(2), o.person ?? null, o.sendKey === undefined ? id : o.sendKey],
  );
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
    expect(r.totals).toEqual({ total: 2, noPerson: 2, alone: 2, aloneNoReview: 1, aloneClockReview: 1, chat: 0, person: 0, unattributed: 0 });
    expect(r.boards).toEqual([{ projectId: "p", ...r.totals }]);
    expect(r.cards.find((c) => c.id === "reviewed")!.transitions.map((t) => t.actor)).toEqual(["engine", "engine", "engine"]);
    db.close();
  });

  test("a chat or a person is named at the step they took, with its class", () => {
    const db = board({
      chat: { rows: [DEPART, ...DELIVER, move("agent:other-chat", "review", "todo"), DEPART, ...DELIVER, ...AUTO_LAND] },
      person: { rows: [DEPART, ...DELIVER, ui("review", "done")], doneActor: "human" },
      hand: { rows: [DEPART, move("agent:coordinator", "in_progress", "done")] },
    });
    const r = run(db);
    expect(r.totals).toMatchObject({ noPerson: 2, chat: 2, person: 1, unattributed: 0 });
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

  test("`user` is a person only from the interface, and done_actor alone names nobody", () => {
    const db = board({
      scripted: { rows: [DEPART, ...DELIVER, api("review", "todo"), DEPART, ...DELIVER, ...AUTO_LAND] },
      flagOnly: { rows: [DEPART, ...DELIVER, move("system", "review", "done")], doneActor: "human" },
    });
    expect(outcomes(db)).toEqual({ scripted: "unattributed", flagOnly: "unattributed" });
    db.close();
  });

  test("an approval row is read with its status row, or counted unsigned", () => {
    const db = board({
      fromUi: { rows: [DEPART, ...DELIVER, ui("review", "done")] },
      rowOnly: { rows: [DEPART, ...DELIVER, move("system", "review", "done")] },
      byChat: { rows: [DEPART, ...DELIVER, move("system", "review", "done")] },
    });
    for (const [task, by] of [["fromUi", "user"], ["rowOnly", "user"], ["byChat", "agent:other-chat"]]) {
      db.run(
        "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, reviewed_by, reviewed_at, created_at) VALUES (?1, ?2, 'dispatcher', 'review', 'review', 'done', 'approved', ?3, ?4, ?4)",
        [`a-${task}`, task!, by!, at(3)],
      );
    }
    expect(outcomes(db)).toEqual({ fromUi: "person", rowOnly: "unattributed", byChat: "chat" });
    db.close();
  });

  test("the engine's own steps are not interventions: node delivery, queued land, CI phase land", () => {
    const db = board({
      node: { rows: [DEPART, ["agent", "delivery", "done"], move("agent", "in_progress", "review"), ...AUTO_LAND] },
      queuedTwice: { rows: [DEPART, ...DELIVER, QUEUED, QUEUED, note(autoLandedNote()), ...LANDED] },
      ciPhase: { rows: [DEPART, ...DELIVER, QUEUED, ...LANDED], landIntent: "auto" },
    });
    expect(outcomes(db)).toEqual({ node: "alone", queuedTwice: "alone", ciPhase: "alone" });
    expect(run(db).classes.merge_retry).toEqual({ person: 0, chat: 0, engine: 0, unattributed: 0 });
    db.close();
  });

  test("a land queued after a failed one is a retry, unsigned unless the auto-land's note says it was its own", () => {
    const db = board({
      asked: { rows: [DEPART, ...DELIVER, note(autoLandedNote()), QUEUED, FAILED, QUEUED, ...LANDED] },
      own: { rows: [DEPART, ...DELIVER, QUEUED, note(autoLandedNote()), FAILED, QUEUED, note(autoLandedNote()), ...LANDED] },
    });
    expect(outcomes(db)).toEqual({ asked: "unattributed", own: "alone" });
    expect(run(db).classes.merge_retry).toEqual({ person: 0, chat: 0, engine: 1, unattributed: 1 });
    db.close();
  });

  test("a conflict is counted with who reported it", () => {
    const db = board({
      a: { rows: [DEPART, ...DELIVER, note("Merge automatico in conflitto con main."), move("system", "review", "in_progress", "il land ha fatto conflitto con main"), ...DELIVER, ...AUTO_LAND] },
      b: { rows: [DEPART, ...DELIVER, move("agent:other-chat", "review", "todo", "conflitto"), DEPART, ...DELIVER, ...AUTO_LAND] },
    });
    expect(outcomes(db)).toEqual({ a: "alone", b: "chat" });
    expect(run(db).classes.conflict).toEqual({ person: 0, chat: 1, engine: 1, unattributed: 0 });
    db.close();
  });

  test("the sample takes every class it can and is the same every time", () => {
    const db = board({
      a1: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] },
      a2: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] },
      a3: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] },
      p: { rows: [DEPART, ...DELIVER, ui("review", "done")] },
    });
    const cards = run(db).cards;
    expect(sample(cards, 2).map((c) => c.outcome)).toEqual(["alone", "person"]);
    expect(sample(cards, 20)).toHaveLength(4);
    expect(sample(cards, 2)).toEqual(sample(cards, 2));
    db.close();
  });

  test("words typed into the card's own session count, the machine's do not", () => {
    const db = board({ a: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] } });
    const say = (blocks: string | null, person: string | null) => turn(db, "x", { blocks, person });
    say('[{"kind":"dispatched-envelope"}]', "owner");
    expect(outcomes(db)).toEqual({ a: "alone" });
    say(null, null);
    expect(outcomes(db)).toEqual({ a: "unattributed" });
    say(null, "owner");
    expect(outcomes(db)).toEqual({ a: "person" });
    db.close();
  });

  const openings = (db: Database, list: string) => db.run("UPDATE app_settings SET relayed_turn_openings = ? WHERE id = 1", [list]);
  const oneTurn = (content: string, o: { list?: string; sendKey?: string | null; blocks?: string } = {}) => {
    const db = board({ a: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] } });
    if (o.list) openings(db, o.list);
    turn(db, content, { person: "owner", sendKey: o.sendKey === undefined ? "k" : o.sendKey, blocks: o.blocks });
    const outcome = outcomes(db).a;
    db.close();
    return outcome;
  };
  const LIST = "Regia\nIl limite d'uso è passato";

  test("a turn that opens with a configured prefix, as a whole word, is not a person typing", () => {
    for (const content of ["Regia: riallinea a main.", "Regia, due cose: riallinea.", "Regia", "Il limite d’uso è passato, riprendi."]) {
      expect([content, oneTurn(content, { list: LIST })]).toEqual([content, "unattributed"]);
    }
    expect(oneTurn("Regiamo la scena?", { list: LIST })).toBe("person");
  });

  test("no prefix is built in: with the setting empty a signed, keyed turn is a person's", () => {
    expect(oneTurn("Regia: riallinea a main.")).toBe("person");
  });

  test("the mark of an agent's message wins over the signature, and no send key proves nobody", () => {
    expect(oneTurn("Regia, due cose", { blocks: '[{"kind":"agent-message"}]' })).toBe("chat");
    expect(oneTurn("continua", { sendKey: null })).toBe("unattributed");
  });

  test("an unsigned step keeps a card a chat also touched out of «no person»", () => {
    const db = board({ a: { rows: [DEPART, ...DELIVER, move("agent:other-chat", "review", "todo"), api("todo", "in_progress"), ...DELIVER, ...AUTO_LAND] } });
    expect(run(db).totals).toMatchObject({ total: 1, noPerson: 0, unattributed: 1, chat: 0 });
    db.close();
  });

  test("an unsigned close is listed once", () => {
    const db = board({ a: { rows: [DEPART, ...DELIVER, api("review", "done")], doneActor: "human" } });
    db.run(
      "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, reviewed_by, reviewed_at, created_at) VALUES ('x', 'a', 'dispatcher', 'review', 'review', 'done', 'approved', 'agent:unknown', ?1, ?1)",
      [at(4)],
    );
    expect(run(db).cards[0]!.interventions.map((i) => [i.cls, i.actor])).toEqual([["approval", "unattributed"]]);
    db.close();
  });

  test("the funnel says what was left out: subtasks, never dispatched, outside the window", () => {
    const db = board({
      counted: { rows: [DEPART, ...DELIVER, ...AUTO_LAND] },
      sub: { rows: [DEPART], parent: "counted" },
      manual: { rows: [ui("todo", "done")] },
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
    expect(window("2026-12-16", "2026-12-23T10:00Z", 0).to).toBe("2026-12-23T10:00:00.000Z");
    expect(() => window("16/12", undefined, 0)).toThrow("YYYY-MM-DD");
  });
});
