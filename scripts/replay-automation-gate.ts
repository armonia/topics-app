/**
 * Replay of the automatic-card gate on a COPY of a board database.
 *
 *   bun run scripts/replay-automation-gate.ts <db-path> [--days 8] [--product id,id]
 *
 * The file is copied to a temp dir first; the original is never opened. Every
 * card born from automation in the window is passed, in birth order, through
 * the same rules as `gateAutomationCard`: twin by normalized title or by the
 * key (`claude_task_id` stands in for the declared cause on old rows), then the
 * reason test. Old callers never sent `kind` or `blocks`, so a card counts as
 * having a reason only through a person's `created_source`, a parent link, or
 * the ids named in `--product`. Prints the three counts and exits 0.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeTaskText } from "../shared/task-similarity";
import { automationCardReason } from "../shared/agent-card-contract";

interface Row {
  id: string; project_id: string; text: string; created_by: string | null; created_source: string | null;
  claude_task_id: string | null; created_at: string; completed_at: string | null; archived: number; status: string;
  parent_task_id: string | null; blocked_by_task_id: string | null;
}

const args = process.argv.slice(2);
const source = args.find((a) => !a.startsWith("--"));
if (!source) { console.error("usage: replay-automation-gate.ts <db-path> [--days N] [--product id,id]"); process.exit(2); }
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const days = Number(flag("--days") ?? 8);
const product = new Set((flag("--product") ?? "").split(",").filter(Boolean));

const dir = mkdtempSync(join(tmpdir(), "replay-gate-"));
try {
  const copy = join(dir, "copy.db");
  copyFileSync(source, copy);
  const db = new Database(copy, { readonly: true });
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db.query(
    "SELECT id, project_id, text, created_by, created_source, claude_task_id, created_at, completed_at, archived, status, parent_task_id, blocked_by_task_id FROM tasks ORDER BY created_at ASC",
  ).all() as Row[];
  const isAuto = (r: Row) => !!r.created_by && r.created_by !== "human";
  // Cards alive at time t: born before t, not finished before t. A finished card's end is `completed_at`.
  const aliveAt = (r: Row, t: string) => r.created_at < t && !(r.completed_at && r.completed_at < t) && !(r.archived && r.status === "done");
  const merged: Array<{ id: string; into: string }> = [];
  const refused: string[] = [];
  const born: string[] = [];
  const dropped = new Set<string>();
  for (const r of rows.filter((x) => isAuto(x) && x.created_at >= since)) {
    if (r.parent_task_id) { born.push(r.id); continue; }
    const text = normalizeTaskText(r.text ?? "");
    const twin = rows.find((o) => o.id !== r.id && !dropped.has(o.id) && o.project_id === r.project_id && !o.parent_task_id
      && aliveAt(o, r.created_at) && (normalizeTaskText(o.text ?? "") === text || (!!o.claude_task_id && o.claude_task_id === r.claude_task_id)));
    if (twin) { merged.push({ id: r.id, into: twin.id }); dropped.add(r.id); continue; }
    const reason = automationCardReason({
      blocks: r.blocked_by_task_id ? r.id : null, source: r.created_source,
      kind: [...product].some((p) => r.id.startsWith(p)) ? "product" : null,
    });
    if (!reason && !(r.created_by?.startsWith("cron:") && r.claude_task_id)) { refused.push(r.id); dropped.add(r.id); continue; }
    born.push(r.id);
  }
  console.log(`window ${days} d: ${born.length + merged.length + refused.length} automatic cards`);
  console.log(`would be born: ${born.length}`);
  console.log(`would be merged into a comment: ${merged.length}`);
  console.log(`would be refused (no reason declared): ${refused.length}`);
  for (const m of merged.slice(0, 10)) console.log(`  merged ${m.id.slice(0, 8)} -> ${m.into.slice(0, 8)}`);
  db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
