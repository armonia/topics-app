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
 * the ids named in `--product` (optional: old rows carry no `kind`). The
 * `-wal` and `-shm` files are copied along, so a live WAL database works.
 * Old `cron:main-ci` rows get the key the cron declares today
 * (`main-ci:<project>`); other automatic rows get the derived key of
 * `mainCiCauseKey` when their title reports the red CI of main. Enforcing is
 * now the DEFAULT of the gate (`TOPICS_AUTOMATION_GATE=warn` goes back to
 * "born with a note"), so the counts below are what the gate does by default.
 * Prints them, how many refused cards a person asked for (must stay 0) and
 * exits 0. With `--expect-born` (the card is not folded into another) or
 * `--expect-merged` (it is) it exits 1 when an id ends up elsewhere.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareTasks, normalizeTaskText } from "../shared/task-similarity";
import { automationCardReason } from "../shared/agent-card-contract";
import { mainCiCauseKey } from "../server/services/card-dedupe";

interface Row {
  id: string; project_id: string; text: string; created_by: string | null; created_source: string | null;
  claude_task_id: string | null; fingerprint?: string | null; created_at: string; completed_at: string | null; archived: number; status: string;
  parent_task_id: string | null; blocked_by_task_id: string | null;
}

const args = process.argv.slice(2);
const source = args.find((a) => !a.startsWith("--"));
if (!source) { console.error("usage: replay-automation-gate.ts <db-path> [--days N] [--product id,id] [--expect-born id,id] [--expect-merged id,id]"); process.exit(2); }
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const days = Number(flag("--days") ?? 8);
const product = new Set((flag("--product") ?? "").split(",").filter(Boolean));

const dir = mkdtempSync(join(tmpdir(), "replay-gate-"));
try {
  const copy = join(dir, "copy.db");
  copyFileSync(source, copy);
  for (const ext of ["-wal", "-shm"]) if (existsSync(source + ext)) copyFileSync(source + ext, copy + ext);
  const db = new Database(copy);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const hasFingerprint = (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).some((c) => c.name === "fingerprint");
  const rows = db.query(
    `SELECT id, project_id, text, created_by, created_source, claude_task_id, ${hasFingerprint ? "fingerprint" : "NULL AS fingerprint"}, created_at, completed_at, archived, status, parent_task_id, blocked_by_task_id FROM tasks ORDER BY created_at ASC`,
  ).all() as Row[];
  // The key a row would have declared: its column, or the one its cron sends today.
  const keyOf = (r: Row) => r.fingerprint || (r.created_by === "cron:main-ci" ? `main-ci:${r.project_id}` : (isAuto(r) ? mainCiCauseKey(r.text ?? "", r.project_id) : null));
  const isAuto = (r: Row) => !!r.created_by && r.created_by !== "human";
  // Cards alive at time t: born before t, not finished before t. A finished card's end is `completed_at`.
  const aliveAt = (r: Row, t: string) => r.created_at < t && !(r.completed_at && r.completed_at < t) && !(r.archived && r.status === "done");
  const merged: Array<{ id: string; into: string }> = [];
  const refused: Array<{ id: string; person: boolean }> = [];
  const born: string[] = [];
  const dropped = new Set<string>();
  for (const r of rows.filter((x) => isAuto(x) && x.created_at >= since)) {
    if (r.parent_task_id) { born.push(r.id); continue; }
    const text = normalizeTaskText(r.text ?? "");
    const twin = rows.find((o) => o.id !== r.id && !dropped.has(o.id) && o.project_id === r.project_id && !o.parent_task_id
      && aliveAt(o, r.created_at) && (normalizeTaskText(o.text ?? "") === text || (!!keyOf(o) && keyOf(o) === keyOf(r)) || compareTasks(r.text ?? "", o.text ?? "").duplicate));
    if (twin) { merged.push({ id: r.id, into: twin.id }); dropped.add(r.id); continue; }
    const reason = automationCardReason({
      blocks: r.blocked_by_task_id ? r.id : null, source: r.created_source,
      kind: [...product].some((p) => r.id.startsWith(p)) ? "product" : null,
    });
    if (!reason && !(r.created_by?.startsWith("cron:") && keyOf(r))) { refused.push({ id: r.id, person: !!r.created_source && /^(message|reminder|task-sync)/i.test(r.created_source) }); dropped.add(r.id); continue; }
    born.push(r.id);
  }
  console.log(`window ${days} d: ${born.length + merged.length + refused.length} automatic cards`);
  console.log(`would be born: ${born.length}`);
  console.log(`would be merged into a comment: ${merged.length}`);
  console.log(`would be refused (no reason declared): ${refused.length}`);
  const asked = refused.filter((x) => x.person).length;
  console.log(`refused cards a person asked for: ${asked} (must stay 0)`);
  console.log(`default (enforce) mode: ${born.length} born, ${merged.length} merged, ${refused.length} refused`);
  console.log(`warn mode: ${born.length + refused.length} born, ${merged.length} merged, 0 refused`);
  // Opt-in assertions: ids (prefixes) that must NOT fold into a comment ("born": old rows carry no `kind`, so
  // whether they pass the reason test is `--product`'s business), or that must fold into one.
  let failed = false;
  const check = (name: string, want: "born" | "merged") => {
    for (const p of (flag(name) ?? "").split(",").filter(Boolean)) {
      const row = rows.find((x) => x.id.startsWith(p));
      const isMerged = merged.some((m) => m.id.startsWith(p));
      const ok = !!row && (want === "merged" ? isMerged : !isMerged);
      if (!ok) failed = true;
      console.log(`${ok ? "ok" : "FAIL"} ${p}: expected ${want}, ${row ? (isMerged ? "merged" : "born") : "not found"}`);
    }
  };
  check("--expect-born", "born");
  check("--expect-merged", "merged");
  for (const m of merged.slice(0, 10)) console.log(`  merged ${m.id.slice(0, 8)} -> ${m.into.slice(0, 8)}`);
  db.close();
  if (failed) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
