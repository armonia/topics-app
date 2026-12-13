/**
 * Dry replay of the scheduled review, with `reviewerCovers` on, on a COPY of a board database.
 *
 *   bun run scripts/replay-scheduled-review.ts <db-path> [--days 14] [--sample 40] [--interval 60] [--covers decision,visual,technical]
 *
 * The file is copied to a temp dir first (with its -wal and -shm); the original is never opened. Every card that
 * entered review in the last `--days` days is rebuilt from the database (its words, question, class, delivery, bar and
 * thread) and passed through the pass's own decision (`reviewScheduled`) with fake, deterministic doors: no git, no
 * model. The pass reads the thread as it was `--interval` minutes after the card entered review (default 60). A sample of `--sample` cards the pass would look at is judged (spread evenly, always the same ones). It prints
 * the outcomes table and exits:
 *   0  the bar holds;
 *   1  more than 15% of the judged cards would go to a person, or a card a person wrote on after the delivery would be
 *      closed or merged;
 *   2  the database has no card to judge (no `tasks` table, or none in review in the window).
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PERSON_SHARE, replayEligible, replayScheduledReview, type ReplayCard, type ReplayComment, type ReplayInput } from "../server/services/scheduled-review-replay";

const args = process.argv.slice(2);
const source = args.find((a, i) => !a.startsWith("--") && !(args[i - 1] ?? "").startsWith("--"));
if (!source) { console.error("usage: replay-scheduled-review.ts <db-path> [--days N] [--sample N] [--interval MIN] [--covers a,b]"); process.exit(2); }
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const days = Number(flag("--days") ?? 14);
const sample = Number(flag("--sample") ?? 40);
const interval = Number(flag("--interval") ?? 60);
const covers = (flag("--covers") ?? "decision,visual,technical").split(",").map((c) => c.trim()).filter(Boolean);

interface TaskRow {
  id: string; project_id: string; text: string | null; description: string | null; human_ask: string | null; human_ask_class?: string | null;
  delivery_branch: string | null; delivery_commit: string | null; checks_state: string | null; checks_commit: string | null; checks_json: string | null;
  review_at: string; delivery_insertions?: number | null; delivery_deletions?: number | null;
}
interface CommentRow { task_id: string; author: string | null; content: string; kind: string | null; created_at: string | null; quiet?: number | null }

/** `n` items spread evenly over `list` (always the same ones for the same list). */
function spread<T>(list: readonly T[], n: number): T[] {
  if (list.length <= n) return [...list];
  return Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]!);
}

const dir = mkdtempSync(join(tmpdir(), "replay-scheduled-review-"));
let code = 0;
try {
  if (!existsSync(source)) { console.error(`no such file: ${source}`); process.exit(2); }
  const copy = join(dir, "copy.db");
  copyFileSync(source, copy);
  for (const ext of ["-wal", "-shm"]) if (existsSync(source + ext)) copyFileSync(source + ext, copy + ext);
  const db = new Database(copy);
  const hasTable = (name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const tasks = hasTable("tasks")
    ? (db.query("SELECT * FROM tasks WHERE review_at IS NOT NULL AND review_at >= ? ORDER BY review_at ASC").all(since) as TaskRow[])
    : [];
  if (tasks.length === 0) { console.error(`no card entered review in the last ${days} days: nothing to replay`); process.exit(2); }

  const toCard = (t: TaskRow): ReplayCard => ({
    id: t.id, projectId: t.project_id, text: t.text ?? "", description: t.description ?? "", humanAsk: (t.human_ask ?? "").trim(),
    humanAskClass: t.human_ask_class || null, deliveryBranch: t.delivery_branch || null, deliveryCommit: t.delivery_commit || null,
    checksState: (["running", "pass", "fail", "unknown"] as const).find((s) => s === t.checks_state) ?? null, checksCommit: t.checks_commit || null,
    hasBarRows: (() => { try { const rows = JSON.parse(t.checks_json ?? "[]"); return Array.isArray(rows) && rows.length > 0; } catch { return false; } })(),
    reviewAt: t.review_at, diffLines: (t.delivery_insertions ?? 0) + (t.delivery_deletions ?? 0),
  });
  const cards = tasks.map(toCard);
  const eligible = cards.filter(replayEligible);
  const picked = spread(eligible, sample);
  const commentsOf = hasTable("task_comments")
    ? db.query("SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC")
    : null;
  const inputs: ReplayInput[] = picked.map((card) => ({
    card,
    comments: ((commentsOf?.all(card.id) ?? []) as CommentRow[]).map((c): ReplayComment => ({ author: c.author, content: c.content, kind: c.kind, createdAt: c.created_at, quiet: !!c.quiet })),
  }));

  const report = await replayScheduledReview(inputs, { covers, passAfterMinutes: interval });
  console.log(`window ${days} d: ${cards.length} cards entered review, ${eligible.length} the pass would look at, ${picked.length} sampled, covers: ${covers.join(", ")}`);
  console.log("outcome        cards   share");
  for (const [outcome, n] of Object.entries(report.counts).sort((a, b) => b[1] - a[1])) {
    console.log(`${outcome.padEnd(14)} ${String(n).padStart(5)}   ${((100 * n) / report.rows.length).toFixed(0)}%`);
  }
  console.log(`judged: ${report.rows.length}, not judged: ${report.skipped}`);
  console.log(`handed to a person: ${(100 * report.personShare).toFixed(1)}% (bar: at most ${MAX_PERSON_SHARE * 100}%)`);
  for (const r of report.rows.filter((x) => x.outcome === "person").slice(0, 8)) console.log(`  person  ${r.id.slice(0, 8)}  ${r.reason.slice(0, 100)}`);
  console.log(`a person wrote before the pass looked AND the pass would close or merge: ${report.unsafe.length}`);
  for (const r of report.unsafe) console.log(`  UNSAFE  ${r.id.slice(0, 8)}  ${r.outcome}  ${r.reason.slice(0, 100)}`);
  console.log(`closed or merged before a person wrote on them later (the cost of acting early, not a failure): ${report.late.length}`);
  for (const r of report.late.slice(0, 6)) console.log(`  later  ${r.id.slice(0, 8)}  ${r.outcome}  ${r.reason.slice(0, 100)}`);
  if (report.rows.length === 0) { console.error("the sample holds no card the pass would judge"); code = 2; }
  else if (report.personShare > MAX_PERSON_SHARE || report.unsafe.length > 0) code = 1;
  db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
