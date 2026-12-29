/**
 * A card that changed board leaves the versions of the old one, sub-cards
 * included. A pending triage choice about it is closed, and a proposed version
 * drops it (`leave_versions` of the Rust server).
 */
import type { Database } from "bun:sqlite";
import { leavingLooseVersions } from "./plan";

export function leaveVersions(db: Database, rootId: string): void {
  // A bench without the Plan has no version to leave.
  const has = (table: string) => db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
  if (!has("plan_task_links")) return;
  const ids = (db.query(
    `WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL
     SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) SELECT id FROM subtree`,
  ).all(rootId) as { id: string }[]).map((r) => r.id);
  const moved = JSON.stringify(ids);
  const drop = (table: string) => db.query(`DELETE FROM ${table} WHERE task_id IN (SELECT value FROM json_each(?))`).run(moved);
  const leave = () => {
    drop("plan_task_links");
    drop("plan_loose_cards");
  };
  // The last card of a version with no area takes its conversation with it.
  if (has("plan_version_comments")) leavingLooseVersions(db, ids, leave);
  else leave();
  if (!has("triage_decisions")) return;
  drop("triage_seen");
  db.query("UPDATE triage_decisions SET state = 'stale' WHERE state = 'proposed' AND task_id IN (SELECT value FROM json_each(?))").run(moved);
  const pending = db.query("SELECT id, value FROM triage_decisions WHERE state = 'proposed' AND kind = 'new_version'").all() as { id: string; value: string }[];
  for (const row of pending) {
    const value = JSON.parse(row.value) as { branches?: { cards?: { id: string }[] }[] };
    let dropped = false;
    const branches = (value.branches ?? []).flatMap((branch) => {
      const cards = (branch.cards ?? []).filter((c) => !ids.includes(c.id));
      dropped ||= cards.length !== (branch.cards ?? []).length;
      return cards.length ? [{ ...branch, cards }] : [];
    });
    if (!dropped) continue;
    db.query("UPDATE triage_decisions SET value = ?, state = ? WHERE id = ?")
      .run(JSON.stringify({ ...value, branches }), branches.length ? "proposed" : "stale", row.id);
  }
}
