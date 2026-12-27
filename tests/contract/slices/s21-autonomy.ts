/**
 * S21, "how many cards reach done on their own" (KANBAN-AUTONOMY-01): the totals
 * of one board, read from the history of cards written straight in the database.
 *
 * @covers RUSTSRV-01, KANBAN-AUTONOMY-01
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Target } from "../target";
import type { Case } from "../cases";

/** One row of a thread: `[author, kind, content, origin?]`, a minute after the one before. */
type Row = [string, string, string, string?];
const DEPARTED: Row = ["dispatcher", "status", "todo→in_progress"];
const DONE: Row = ["system", "status", "review→done"];
const DELIVERED: Row = ["agent", "status", "in_progress→review"];

interface Card { board?: string; rows: Row[]; topic?: string; doneActor?: string; approval?: string; land?: string; parent?: string; attempts?: number; turns?: [string, string | null, string | null, string | null][] }

const CARDS: Record<string, Card> = {
  alone: { rows: [DEPARTED, DELIVERED, DONE] },
  "alone, looked at by the clock": { rows: [DEPARTED, DELIVERED, ["system", "status", "review→done · ripasso a orario"]] },
  "approved in the interface": { rows: [DEPARTED, DELIVERED, ["user", "status", "review→done", "interface"]] },
  "approved through the API": { rows: [DEPARTED, DELIVERED, ["user", "status", "review→done"]] },
  "a guest commented": { rows: [DEPARTED, ["guest:device", "comment", "looks fine"], DONE] },
  "a chat sent it back": { topic: "own", rows: [DEPARTED, DELIVERED, ["agent:other", "status", "review→todo"], DONE] },
  "an unknown agent wrote": { rows: [DEPARTED, ["agent:unknown", "comment", "hello"], DONE] },
  "its own session delivered": { rows: [DEPARTED, ["agent:earlier", "delivery", "done"], ["agent:earlier", "comment", "note"], DONE] },
  "an earlier session nobody knows": { rows: [DEPARTED, ["agent:elsewhere", "comment", "note"], DONE] },
  "a conflict with a chat": { rows: [DEPARTED, ["agent:coordinator", "comment", "c’è un conflitto"], DONE] },
  "approved in the approvals": { doneActor: "human", approval: "user", rows: [DEPARTED, DELIVERED] },
  "written before it left": { rows: [["user", "comment", "please", "interface"], DEPARTED, DONE] },
  "no history, a dispatch attempt": { attempts: 1, rows: [] },
  "closed as a person, unsigned": { doneActor: "human", rows: [DEPARTED, DELIVERED] },
  "merged, nobody asked": { rows: [DEPARTED, DELIVERED, ["system", "service", "Mergiato su main."]] },
  "merged by the auto land": { rows: [DEPARTED, DELIVERED, ["system", "service", "Atterrata da sola."], ["system", "service", "Mergiato su main."]] },
  "a land run again": { rows: [DEPARTED, ["system", "service", "Land NON riuscito."], ["system", "service", "Land accodato."], DONE] },
  "a person typed in its session": { topic: "own", rows: [DEPARTED, DONE], turns: [["try the other file", "person", "key", null]] },
  "an automation typed in its session": { topic: "own", rows: [DEPARTED, DONE], turns: [["Nightly run: check", "person", "key", null]] },
  "a turn with no send key": { topic: "own", rows: [DEPARTED, DONE], turns: [["from a script", "person", null, null]] },
  "a machine wrote in its session": { topic: "own", rows: [DEPARTED, DONE], turns: [["woken", null, null, '[{"kind":"command-wake"},{"kind":"process-exit"}]']] },
  "an agent wrote in its session": { topic: "own", rows: [DEPARTED, DONE], turns: [["a message", null, null, '[{"kind":"agent-message"}]']] },
  "a subtask": { parent: "parent", rows: [DEPARTED, DONE] },
  "never dispatched": { rows: [DONE] },
  "another board": { board: "elsewhere", rows: [DEPARTED, DONE] },
};

export function cases(target: Target, _repo: string): Case[] {
  let seeded = false;
  /** Cards closed an hour ago: no route writes a history. */
  const seed = (): void => {
    if (seeded) return;
    seeded = true;
    const db = new Database(join(target.dataDir, "topics.db"));
    const start = Date.now() - 3_600_000;
    const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
    try {
      db.run("PRAGMA busy_timeout = 5000");
      db.run("PRAGMA foreign_keys = OFF");
      db.run("INSERT INTO app_settings (id, relayed_turn_openings) VALUES (1, 'Nightly run') ON CONFLICT(id) DO UPDATE SET relayed_turn_openings = excluded.relayed_turn_openings");
      for (const [i, [name, card]] of Object.entries(CARDS).entries()) {
        const id = `autonomy-${i}`;
        const topic = card.topic ? `${card.topic}-${i}` : null;
        if (topic) db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [topic, name, topic, `topic:${topic}`, at(0), at(0)]);
        db.run(
          "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, completed_at, assigned_topic_id, done_actor, land_intent, parent_task_id, dispatch_attempts) VALUES (?, ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?, ?)",
          [id, card.board ?? "autonomy", name, at(0), at(30), at(30), topic, card.doneActor ?? null, card.land ?? null, card.parent ?? null, card.attempts ?? 0],
        );
        if (card.approval) db.run("INSERT INTO approvals (id, task_id, requested_by, approval_type, status, reviewed_by, reviewed_at, created_at) VALUES (?, ?, 'agent', 'review', 'approved', ?, ?, ?)", [`${id}-approval`, id, card.approval, at(20), at(20)]);
        for (const [n, [author, kind, content, origin]] of card.rows.entries()) {
          db.run("INSERT INTO task_comments (id, task_id, author, kind, content, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [`${id}-${n}`, id, author, kind, content, origin ?? null, at(n + 1)]);
        }
        for (const [n, [content, person, key, blocks]] of (card.turns ?? []).entries()) {
          db.run(
            "INSERT INTO messages (id, session_key, role, content, blocks, author_person_id, client_message_id, partial, timestamp, sort_order) VALUES (?, ?, 'user', ?, ?, ?, ?, 0, ?, ?)",
            [`${id}-turn-${n}`, `topic:${topic}`, content, blocks, person, key, at(10), n],
          );
        }
      }
    } finally { db.close(); }
  };
  const read = (name: string, board: string): Case => ({
    name, method: "GET", match: "value",
    get path() { seed(); return `/api/boards/${board}/autonomy`; },
  });
  return [
    read("the totals of a board", "autonomy"),
    read("the totals of the other board", "elsewhere"),
    read("a board with no card", "nobody"),
  ];
}
