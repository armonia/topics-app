/**
 * The bench of the reading and comment areas: one seeded database, Rust's answer
 * held to what Bun answered on the same rows with the modules of other cards
 * replaced as the Rust fake replaces them (recorded in `<test>.cases.json`).
 */
import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migratedDatabase } from "../../chat-schema";
import type { recordedCases } from "../../recorded";
import { kept, masked, rowChanges, sharedWithBun, snapshot, sorted, startRust, twins, type Outcome } from "./harness";

export const NOW = "2026-07-09T10:00:00.000Z";

/** What the fake of `src/fake` answers; the stubs below answer the same. */
export interface Answers {
  ownerNames?: string[];
  waitOnPerson?: boolean;
  agentAsk?: string;
  waitsLine?: string;
  channelPlace?: boolean;
  pausedProject?: string;
  queueReason?: boolean;
  previewImages?: Record<string, string[]>;
  elsewhere?: Record<string, unknown>;
  reviewMinutes?: number;
  freshAgentComment?: boolean;
  /** The parsers and the words a review card's place is decided on are the real ones, not echoes. */
  realReview?: boolean;
  /** What the running process says of the review cards (`ReviewSignals`): session keys, card ids, card ids, boards. */
  liveSessions?: string[];
  queuedChecks?: string[];
  fallenLands?: string[];
  redMains?: string[];
  /** Titles of the cards whose sight a reviewer already took. */
  sights?: string[];
}

export const PID = "topics-app-abc123";

let empty: Uint8Array | null = null;

/** A database of the real migrations, without the rows they plant (random ids, instants). */
export function seedDb(): Database {
  if (empty) return Database.deserialize(empty);
  const dir = mkdtempSync(join(tmpdir(), "tasks-seed-"));
  const made = migratedDatabase(join(dir, "seed.db"));
  made.run("PRAGMA foreign_keys = OFF");
  const tables = made.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  for (const { name } of tables) if (name !== "schema_migrations" && name !== "app_settings") made.run(`DELETE FROM "${name}"`);
  empty = made.serialize();
  made.close();
  rmSync(dir, { recursive: true, force: true });
  return Database.deserialize(empty);
}

type Row = Record<string, string | number | null>;

/** Columns the schema demands and the case does not speak of. */
function required(db: Database, table: string, row: Row): Row {
  const out: Row = {};
  for (const c of db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>) {
    if (c.name in row || c.dflt_value !== null || !(c.notnull || c.pk)) continue;
    if (c.pk && c.type === "INTEGER") continue;
    out[c.name] = c.name === "role" ? "user" : c.type === "INTEGER" || c.type === "REAL" ? 0 : /_at$/.test(c.name) ? "2026-07-01T10:00:00.000Z" : String(row.id ?? "x");
  }
  return out;
}

export function insert(db: Database, table: string, given: Row) {
  const row = { ...required(db, table, given), ...given };
  const keys = Object.keys(row);
  db.query(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]!));
}

export function card(db: Database, id: string, over: Row = {}) {
  insert(db, "tasks", {
    id, project_id: PID, text: `card ${id}`, status: "todo",
    created_at: "2026-07-01T10:00:00.000Z", updated_at: "2026-07-01T10:00:00.000Z", ...over,
  });
}

let commentSeq = 0;
export function comment(db: Database, taskId: string, content: string, over: Row = {}) {
  commentSeq += 1;
  insert(db, "task_comments", {
    id: `c${commentSeq}`, task_id: taskId, author: "user", content, kind: "comment",
    created_at: `2026-07-02T10:${String(commentSeq % 60).padStart(2, "0")}:00.000Z`, ...over,
  });
}

/** The echo of the queue context carries the wall clock of each side. */
const clockless = (s: string) => s.replace(/"now":"[^"]+"/g, '"now":""');

export async function bench(cases: ReturnType<typeof recordedCases>, seed: (db: Database) => void) {
  const rust = startRust();
  return {
    stop: () => rust.stop(),
    /** A fresh database for one scenario; `seeded` replaces the common one. */
    open(opts: Answers = {}, extra?: (db: Database) => void, seeded?: Database) {
      const db = seeded ?? seedDb();
      commentSeq = 0;
      if (!seeded) seed(db);
      extra?.(db);
      const pair = twins(db);
      const before = snapshot(pair.rustPath);
      let now = NOW;
      return {
        pair,
        at(time: string) {
          now = time;
        },
        /** Holds Rust's answer (key order too) and side calls to the recorded ones. */
        async same(fn: string, args: Record<string, unknown>) {
          const want = cases.take(`${fn} ${Bun.hash(JSON.stringify(args)).toString(36)}`);
          const got = await rust.ask({ fn, args, db: pair.rustPath, now, answers: opts as Record<string, unknown> });
          const { calls: rustCalls = [], ...outcome } = sharedWithBun(got);
          expect(answered(asRecorded(outcome), rustCalls), `${fn} ${JSON.stringify(args)}: ${JSON.stringify(outcome)}`).toEqual(want);
          return outcome as Outcome & { ok?: any };
        },
        sameRows() {
          expect(rowChanges(pair.rustPath, before)).toEqual(cases.take("rows"));
        },
        close: () => pair.close(),
      };
    },
  };
}

/**
 * `question_of_an_older_turn` now asks where Bun had it queued (`review-cards.ts`). Only the two fields that say so are
 * put back as recorded, and only while they say exactly that: anything else that moves still changes the answer's print.
 */
const asRecorded = <T>(outcome: T): T => JSON.parse(JSON.stringify(outcome), (_key, v) => {
  if (v?.id !== "question_of_an_older_turn" || v.reviewPlace?.reason?.key !== "board.review.ask.question" || v.waitOnPerson?.reason !== "question") return v;
  const { waitOnPerson: _newer, ...card } = v;
  return { ...card, reviewPlace: { section: "moving", at: { key: "board.review.at.queued" }, lands: true } };
}) as T;

/** An answer and its side calls, as a case records them. */
export const answered = (outcome: unknown, calls: unknown[]) => ({
  said: kept(JSON.parse(clockless(JSON.stringify(masked(outcome))))),
  calls: kept(JSON.parse(clockless(JSON.stringify(sorted(masked(calls)))))),
});
