/**
 * A machine that stopped answering leaves the chosen machines by itself and comes
 * back as soon as it answers (the `seats` voice kept losing hours to a dead node
 * that stayed chosen). Two kinds of choice name a machine: a board's dispatch
 * machine and the pin on a queued card.
 *
 * - A pin the system made (an overflow) is just cleared: the dispatcher picks again.
 * - A choice a person made stays theirs: it is paused, remembered in
 *   `topics_check_paused_pins`, written on the card, and restored on return.
 *
 * Nothing here names a machine: ids and names come from the `machines` table, and
 * the silence threshold from the `topicsCheck` setting (`silentNodeHours`).
 */
import type { Database } from "bun:sqlite";
import type { CureReport, Sample, Thresholds } from "./topics-check";
import type { Task, TaskService } from "./tasks";

const HOUR_MS = 3_600_000;
const AUTHOR = "topics-check";

export interface SilentNodeDeps {
  db: Database;
  svc: Pick<TaskService, "get" | "update" | "addComment">;
  emit: (task: Task) => void;
  now?: () => number;
}

const hoursText = (h: number) => (h < 1 ? "meno di un'ora" : `${Math.round(h)} h`); // allow-italian: board comment

/**
 * Standing service lines for the board choices still paused. The round's report
 * lives one sample; the pause lasts until the machine answers, so the view reads
 * it from the table every time it is asked.
 */
export function pausedBoardNotes(db: Database, at: number = Date.now()): string[] {
  const rows = db.query(
    "SELECT p.paused_at AS pausedAt, COALESCE(m.name, p.machine_id) AS name FROM topics_check_paused_pins p LEFT JOIN machines m ON m.id = p.machine_id WHERE p.kind = 'board' ORDER BY p.paused_at",
  ).all() as { pausedAt: string; name: string }[];
  return rows.map((r) => {
    const h = (at - Date.parse(r.pausedAt)) / HOUR_MS;
    return `«${r.name}» non risponde: la scelta della board è in pausa da ${hoursText(Number.isFinite(h) ? h : 0)}, la rimetto com'era appena risponde.`; // allow-italian: board comment
  });
}

export function createSilentNodeCure(deps: SilentNodeDeps) {
  const { db, svc } = deps;
  const now = deps.now ?? Date.now;
  const note = (taskId: string, content: string) => svc.addComment({ taskId, author: "system", kind: "service", content });

  function release(kind: "board" | "card", refId: string, machineId: string, name: string, reports: CureReport[]) {
    db.query("DELETE FROM topics_check_paused_pins WHERE kind = ? AND ref_id = ?").run(kind, refId);
    if (kind === "board") {
      const r = db.query("UPDATE board_settings SET dispatch_machine_id = ? WHERE project_id = ? AND dispatch_machine_id IS NULL").run(machineId, refId);
      if (r.changes) reports.push({ key: `silent-node-back:board:${refId}`, outcome: "cured" });
      return;
    }
    const row = db.query("SELECT status, machine_id AS machine, stay_local AS stayLocal, archived FROM tasks WHERE id = ?").get(refId) as
      { status: string; machine: string | null; stayLocal: number | null; archived: number | null } | null;
    if (!row || row.archived || row.status !== "todo" || row.machine || row.stayLocal) return;
    deps.emit(svc.update({ taskId: refId, actor: "agent", by: AUTHOR, patch: { machineId } }));
    note(refId, `«${name}» risponde di nuovo: la scelta fatta a mano è tornata su di lui.`); // allow-italian: board comment
    reports.push({ key: `silent-node-back:card:${refId}`, outcome: "cured" });
  }

  function pause(kind: "board" | "card", refId: string, machineId: string) {
    db.query("INSERT OR REPLACE INTO topics_check_paused_pins (kind, ref_id, machine_id, paused_at) VALUES (?, ?, ?, ?)")
      .run(kind, refId, machineId, new Date(now()).toISOString());
  }

  return {
    /** One round: park the silent machines' choices, restore those of machines that answer again. */
    run(sample: Sample, t: Thresholds): CureReport[] {
      const reports: CureReport[] = [];
      const at = now();
      const names = new Map(sample.machines.map((m) => [m.id, m.name]));
      const back = new Set(sample.machines.filter((m) => m.online).map((m) => m.id));
      const paused = db.query("SELECT kind, ref_id AS ref, machine_id AS machine FROM topics_check_paused_pins").all() as { kind: "board" | "card"; ref: string; machine: string }[];
      for (const p of paused) if (back.has(p.machine)) release(p.kind, p.ref, p.machine, names.get(p.machine) ?? p.machine, reports);

      for (const m of sample.machines) {
        if (m.online || at - m.heartbeatAt < t.silentNodeHours * HOUR_MS) continue;
        const silentH = m.heartbeatAt ? (at - m.heartbeatAt) / HOUR_MS : null;
        const since = silentH === null ? "da sempre" : `da ${hoursText(silentH)}`; // allow-italian: board comment
        const line = `«${m.name}» non risponde ${since}: lo tolgo dalle macchine scelte, rientra da solo appena risponde.`; // allow-italian: board comment
        // A person's board choice: paused, restored on return.
        const boards = db.query("SELECT project_id AS id FROM board_settings WHERE dispatch_machine_id = ? AND COALESCE(dispatch_stay_local, 0) = 0").all(m.id) as { id: string }[];
        for (const b of boards) {
          pause("board", b.id, m.id);
          db.query("UPDATE board_settings SET dispatch_machine_id = NULL WHERE project_id = ?").run(b.id);
          reports.push({ key: `silent-node:board:${b.id}`, outcome: "cured", note: `${line} La scelta della board era tua: la rimetto com'era quando risponde.` }); // allow-italian: board comment
        }
        const cards = db.query(
          "SELECT id, overflowed_at AS overflowed FROM tasks WHERE machine_id = ? AND COALESCE(stay_local, 0) = 0 AND status = 'todo' AND COALESCE(archived, 0) = 0 AND node_run_open IS NOT 1 AND delegated_start_capability_id IS NULL AND COALESCE(claude_task_id, '') NOT LIKE 'node-run:%'",
        ).all(m.id) as { id: string; overflowed: string | null }[];
        for (const c of cards) {
          if (!c.overflowed) pause("card", c.id, m.id);
          deps.emit(svc.update({ taskId: c.id, actor: "agent", by: AUTHOR, patch: { machineId: null } }));
          note(c.id, c.overflowed ? line : `${line} La scelta era tua: la rimetto com'era quando risponde.`); // allow-italian: board comment
          reports.push({ key: `silent-node:card:${c.id}`, outcome: "cured" });
        }
      }
      return reports;
    },
  };
}
