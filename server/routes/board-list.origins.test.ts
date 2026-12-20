/**
 * The origin chips of a board with Done visible, counted WITHOUT the closed cards.
 *
 * `?doneLimit=N&doneOrigins=1` answers the N newest closed cards plus the closed
 * cards grouped by origin. The chips of the client count the open cards, those
 * rows and these groups, and must read exactly what they read on the complete
 * list. This test builds a board with every shape of origin, reads it both ways
 * and compares the chip numbers the client computes (`countOwners`,
 * `channelTree`, the no-channel count).
 *
 * @covers FEEDCOST-02
 */
import { test, expect, describe } from "bun:test";
import type { Database } from "bun:sqlite";
import { freshDb, svc } from "../services/tasks-test-db";
import { boardListBody } from "./board-list";
import { countOwners, channelTree } from "../../client/src/components/Board/cardOrigin";
import { chipCounts } from "../../client/src/components/Board/doneOrigins";

const BOARD = "board-1";
const PERSON = "Dora Rossi";

function seed(db: Database, closed: number, spread = 0) {
  db.run("ALTER TABLE topics ADD COLUMN name TEXT");
  db.run("ALTER TABLE topics ADD COLUMN icon TEXT");
  const topic = db.prepare("INSERT INTO topics (id, name, icon, project_path) VALUES (?, ?, ?, ?)");
  topic.run("ch-discord", "Server › general", "Discord", "/home/u/.topics/agents/jarvis");
  topic.run("ch-wa", "Famiglia", "WhatsApp", null);
  topic.run("chat-plain", "una chat", null, null);
  topic.run("chat-agent", "agente", null, "/home/u/.topics/agents/gtm");
  const insertTask = db.prepare(`INSERT INTO tasks (id, project_id, text, status, priority, kanban_order, created_at, updated_at, completed_at,
    created_by, assigned_to, scheduled_by, channel_topic_id, origin_topic_id, created_by_topic_id)
    VALUES (?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const shapes: Array<[string | null, string | null, string | null, string | null, string | null, string | null]> = [
    ["human", null, null, null, null, null],
    ["agent:jarvis", null, null, null, null, null],
    ["agent:api", null, null, null, null, null],
    ["agent:session", null, null, null, null, null],
    ["cron:nightly", null, null, null, null, null],
    ["agent:foo", "Dora", null, null, null, null],
    ["agent:foo", "jarvis", null, null, null, null],
    [null, null, "cron:x", null, null, null],
    ["agent:foo", null, null, "ch-discord", null, null],
    ["agent:foo", null, null, null, "ch-wa", null],
    ["agent:foo", null, null, null, "chat-plain", null],
    ["agent:foo", null, null, null, null, "chat-agent"],
    ["agent:foo", null, null, "gone", null, null],
    [null, null, null, null, null, null],
  ];
  // `spread`: that many distinct chats, half of them channels, each the opener of some closed cards.
  for (let k = 0; k < spread; k++) topic.run(`sp-${k}`, `Server ${k % 40} › room ${k}`, k % 2 ? "Discord" : null, k % 7 === 0 ? "/home/u/.topics/agents/a" + (k % 5) : null);
  const stamp = (i: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + i * 60_000).toISOString();
  db.run("BEGIN");
  for (let i = 0; i < closed; i++) {
    const [by, as, sch, ch, org0, cby] = shapes[i % shapes.length];
    const org = spread && i % 3 ? `sp-${i % spread}` : org0;
    insertTask.run(`d${i}`, BOARD, `closed ${i}`, "done", i, stamp(i), stamp(i), stamp(i), by, as, sch, ch, org, cby);
  }
  for (let i = 0; i < 6; i++) {
    const [by, as, sch, ch, org, cby] = shapes[(i * 3) % shapes.length];
    insertTask.run(`o${i}`, BOARD, `open ${i}`, i % 2 ? "todo" : "review", 1000 + i, stamp(i), stamp(i), null, by, as, sch, ch, org, cby);
  }
  db.run("COMMIT");
}

const q = (doneLimit?: number, doneOrigins?: boolean) => ({
  projectId: BOARD, status: undefined, labels: undefined, archived: false, doneLimit, doneOrigins,
});

/** The chips as the board counts them: the cards that are not closed, plus the groups when there are. */
function chips(body: { tasks: any[]; doneOrigins?: any[] }) {
  const rows = body.doneOrigins ? body.tasks.filter((t) => t.status !== "done") : body.tasks;
  return chipCounts(rows, body.doneOrigins ?? [], PERSON);
}

describe("done origins", () => {
  test("the chips of the capped read plus the groups equal the chips of the complete list", () => {
    const db = freshDb();
    seed(db, 300);
    const s = svc(db);
    const full = boardListBody(s, q());
    const capped = boardListBody(s, q(20, true));
    expect(capped.tasks.length).toBeLessThan(full.tasks.length);
    expect(capped.doneOrigins!.length).toBeLessThan(60);
    expect(chips(capped)).toEqual(chips(full));
    // the full list's chips are the plain per-card ones (the reference the groups must reach)
    expect(chips(full).owners).toEqual(countOwners(full.tasks as any, PERSON));
    expect(chips(full).tree).toEqual(channelTree(full.tasks as any));
  });

  test("chats that read the same fold into one origin, and the numbers still match", () => {
    const db = freshDb();
    seed(db, 400, 60);
    const s = svc(db);
    const full = boardListBody(s, q());
    const capped = boardListBody(s, q(20, true));
    const raw = (db.query(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM tasks WHERE status = 'done' AND archived = 0
      GROUP BY created_by, scheduled_by IS NOT NULL, assigned_to, channel_topic_id, origin_topic_id, created_by_topic_id)`).get() as { n: number }).n;
    expect(capped.doneOrigins!.length).toBeLessThan(raw);
    expect(chips(capped)).toEqual(chips(full));
  });

  test("a read without the parameter carries no groups", () => {
    const db = freshDb();
    seed(db, 30);
    expect(boardListBody(svc(db), q(10)).doneOrigins).toBeUndefined();
  });

  test("the cost of the groups on a board the size of the real one (about 1,000 distinct origins)", () => {
    const db = freshDb();
    seed(db, 2400, 1000);
    const s = svc(db);
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      boardListBody(s, q(120, true));
      times.push(performance.now() - t0);
    }
    const base: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      boardListBody(s, q(120, false));
      base.push(performance.now() - t0);
    }
    const p = (a: number[]) => [...a].sort((x, y) => x - y)[Math.ceil(0.95 * a.length) - 1].toFixed(1);
    console.log(`doneOrigins groups ${boardListBody(s, q(120, true)).doneOrigins!.length}, timing: capped p95 ${p(base)} ms, with groups p95 ${p(times)} ms`);
  });
});
