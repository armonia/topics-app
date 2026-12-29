#!/usr/bin/env bun
/**
 * Puts back in line the messages that were born twins between 27 and 29/12/2026, when the Rust server
 * read the place of a new message before the transaction that wrote it (CHAT-PERSIST-04): same parent,
 * same branch 0, so the chat marked both «1/2», with arrows that led nowhere, in an order that could change.
 *
 * Twins become a chain by order, then timestamp, then rowid; what hung from any of them follows in the
 * order it already had. Real versions (different branch numbers) stay versions and keep their numbers:
 * at most their common parent moves. The whole chat is numbered again only from the first twin on.
 *
 *   bun run scripts/ops/repair-twin-messages.ts --db PATH [--dry]
 *
 * It clones the database next to itself first, with the write lock held: safe while the server runs.
 * DELETE THIS SCRIPT and its test once the production database has been repaired.
 */
import { Database } from "bun:sqlite";
import { constants, copyFileSync, existsSync } from "node:fs";

/** The first evening of the Rust server: older twins have other causes. */
const SINCE = "2026-12-27";

interface Row { rowid: number; id: string; parent: string | null; branch: number; order: number; at: string }
/** Rows that share a parent and stay together: one message, or the versions of one. */
interface Block { rows: Row[]; from: string | null; active: number | undefined }
export interface Repaired { session: string; groups: number; moved: number; renumbered: number }
export interface Report { groupsBefore: number; groupsAfter: number; rowsTouched: number; skipped: string[]; chats: Repaired[] }

const byBirth = (a: Row, b: Row) => a.order - b.order || (a.at < b.at ? -1 : a.at > b.at ? 1 : a.rowid - b.rowid);

/** From the index on the time: the whole table is gigabytes, and the write lock waits for this. */
const GROUPS = `SELECT session_key AS session, parent_id AS parent FROM messages m INDEXED BY idx_messages_timestamp WHERE timestamp >= '${SINCE}' AND branch_index = 0
  AND parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.parent_id = m.parent_id AND o.session_key = m.session_key
    AND o.branch_index = 0 AND o.timestamp < '${SINCE}')
  GROUP BY session_key, parent_id HAVING COUNT(*) > 1`;
const CHAT = `SELECT rowid, id, parent_id AS parent, branch_index AS branch, sort_order AS "order", timestamp AS at
  FROM messages WHERE session_key = ?`;

export function twinGroups(db: Database): { session: string; parent: string }[] {
  return db.query(GROUPS).all() as { session: string; parent: string }[];
}

function repairChat(db: Database, session: string, twins: Set<string>, skipped: string[]): Repaired {
  const rows = db.query(CHAT).all(session) as Row[];
  rows.sort(byBirth);
  const children = new Map<string, Row[]>();
  for (const row of rows) if (row.parent) children.set(row.parent, [...(children.get(row.parent) ?? []), row]);
  const active = new Map((db.query("SELECT parent_id AS parent, active_branch_index AS i FROM active_branches WHERE session_key = ?")
    .all(session) as { parent: string; i: number }[]).map((a) => [a.parent, a.i]));

  const done = new Set<string>();
  const parentOf = new Map<Row, string>();
  const moved: { block: Block; to: string }[] = [];
  const blocksUnder = (parent: string): Block[] => {
    const under = children.get(parent) ?? [];
    if (!under.length) return [];
    if (under.length > 1 && under.every((r) => r.branch === 0)) {
      done.add(parent);
      return under.map((row) => ({ rows: [row], from: parent, active: undefined }));
    }
    return [{ rows: under, from: parent, active: active.get(parent) }];
  };

  // From the top: the line of a group takes in the groups that hang below it.
  for (const start of rows.map((r) => r.id).filter((id) => twins.has(id))) {
    if (done.has(start)) continue;
    let waiting = blocksUnder(start);
    if (waiting.length < 2) {
      skipped.push(`${session} ${start}: twins and versions under one message`);
      continue;
    }
    let tail = start;
    while (waiting.length) {
      waiting.sort((a, b) => byBirth(a.rows[0]!, b.rows[0]!));
      const block = waiting.shift()!;
      if (block.from !== tail) {
        moved.push({ block, to: tail });
        for (const row of block.rows) parentOf.set(row, tail);
      }
      // Alone, it carries what hangs from it as it is.
      if (!waiting.length) break;
      const shown = block.rows.find((r) => r.branch === (block.active ?? 0)) ?? block.rows[0]!;
      tail = shown.id;
      waiting = waiting.concat(blocksUnder(tail));
    }
  }

  const setParent = db.query("UPDATE messages SET parent_id = ? WHERE rowid = ?");
  for (const [row, parent] of parentOf) setParent.run(parent, row.rowid);
  // The version on screen is noted under the parent, so the note moves with the versions.
  const forget = db.query("DELETE FROM active_branches WHERE session_key = ? AND parent_id = ?");
  for (const { block, to } of moved) for (const parent of [block.from, to]) forget.run(session, parent);
  const note = db.query("INSERT OR REPLACE INTO active_branches (parent_id, session_key, active_branch_index) VALUES (?, ?, ?)");
  for (const { block, to } of moved) if (block.active !== undefined) note.run(to, session, block.active);

  const setOrder = db.query("UPDATE messages SET sort_order = ? WHERE rowid = ?");
  const orderOf = new Map<string, number>();
  let last = -Infinity;
  let started = false;
  const touched = new Set(parentOf.keys());
  for (const row of rows) {
    started ||= twins.has(row.parent ?? "");
    const order = started ? Math.max(row.order, last + 1) : row.order;
    last = Math.max(last, order);
    orderOf.set(row.id, order);
    if (order === row.order) continue;
    setOrder.run(order, row.rowid);
    touched.add(row);
  }
  for (const [row, parent] of parentOf) {
    if (orderOf.get(parent)! >= orderOf.get(row.id)!) throw new Error(`${session}: ${row.id} would come before its parent ${parent}`);
  }
  return { session, groups: [...twins].filter((id) => done.has(id)).length, moved: parentOf.size, renumbered: touched.size - parentOf.size };
}

/** Repairs every chat with twins, all or none. The caller holds the transaction. */
export function repairTwins(db: Database): Report {
  const found = twinGroups(db);
  const skipped: string[] = [];
  const chats = [...new Set(found.map((g) => g.session))].map((session) =>
    repairChat(db, session, new Set(found.filter((g) => g.session === session).map((g) => g.parent)), skipped));
  const rowsTouched = chats.reduce((sum, c) => sum + c.moved + c.renumbered, 0);
  return { groupsBefore: found.length, groupsAfter: twinGroups(db).length, rowsTouched, skipped, chats };
}

function main(argv: string[]): number {
  const path = argv[argv.indexOf("--db") + 1];
  const dry = argv.includes("--dry");
  if (!argv.includes("--db") || !path || !existsSync(path)) {
    console.error("usage: bun run scripts/ops/repair-twin-messages.ts --db PATH [--dry]");
    return 2;
  }
  const db = new Database(path, { readwrite: true });
  db.run("PRAGMA busy_timeout = 30000");
  // Read once before taking the lock: under it these pages are already in memory.
  for (const session of new Set(twinGroups(db).map((g) => g.session))) db.query(CHAT).all(session);
  const locked = performance.now();
  db.run("BEGIN IMMEDIATE");
  try {
    if (!dry) {
      // Nobody else can write now, so the two files are of the same moment.
      const copy = `${path}.before-twins-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(path, copy, constants.COPYFILE_FICLONE);
      if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE);
      console.log(`copy of the database as it was: ${copy}`);
    }
    const report = repairTwins(db);
    for (const c of report.chats) console.log(`${c.session}: ${c.groups} groups, ${c.moved} moved, ${c.renumbered} only renumbered`);
    for (const s of report.skipped) console.log(`left alone: ${s}`);
    console.log(`groups ${report.groupsBefore} -> ${report.groupsAfter}, rows touched ${report.rowsTouched}`);
    if (dry) {
      db.run("ROLLBACK");
      console.log("dry run: nothing written");
      return 0;
    }
    db.run("COMMIT");
    console.log(`write lock held ${Math.round(performance.now() - locked)} ms`);
    return 0;
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
