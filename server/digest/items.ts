/**
 * WHAT THE DECISION DIGEST TALKS ABOUT: the needs-you rows, read once more with
 * the card's open question, plus the automations that keep failing.
 *
 * Pure: the caller hands in the rows (`needsYouList`), a lookup for the card
 * behind a row and the scheduled jobs. Nothing here reads a database.
 */
import { createHash } from "node:crypto";
import type { NeedsYouRow } from "../../shared/needs-you";

export type DigestSource = NeedsYouRow["source"] | "job";

/** The open question of a card, as the board's quick-reply buttons see it. */
export interface CardQuestion { text: string; options: string[]; askId: string | null }

/** What the digest needs to know about the card behind a row. */
export interface CardDetail { projectId: string; group: string; question: CardQuestion | null }

/** The few fields of a scheduled job the failing-automation line reads. */
export interface JobSummary { id: string; name: string; enabled: boolean; lastRun: { status: string } | null }

export interface DigestItem {
  /** Same identity as the needs-you row (`task:<id>`, `entry:<id>`, `topic:<id>`), or `job:<id>`. */
  key: string;
  source: DigestSource;
  /** Project name, or the section the row belongs to. */
  group: string;
  title: string;
  question: string | null;
  /** Verbatim option texts: what the quick-reply button would post. */
  options: string[];
  recommended: string | null;
  /** Short hash of title, question and options: a reply to a changed item is refused. */
  signature: string;
  since: number | null;
  due: number | null;
  taskId: string | null;
  projectId: string | null;
  askId: string | null;
}

/** Last-run statuses that mean the job is broken (`server/schedule/store.ts`). */
const FAILED_RUN = new Set(["error", "timeout", "failed_to_start"]);

export const GROUP_CHATS = "Chat";
export const GROUP_WAITING = "In attesa";
export const GROUP_AUTOMATIONS = "Automazioni";
const GROUP_BOARD = "Altro";

/** The suffix an agent puts on the option it recommends (board-base.ts, ask contract). */
const RECOMMENDED_SUFFIX = /\s*\((?:consigliata|consigliato|recommended)\)\s*$/i; // allow-italian: the suffix agents write, matched by value

/** The option without its "recommended" mark, for reading. */
export function optionLabel(option: string): string {
  return option.replace(RECOMMENDED_SUFFIX, "").trim();
}

/** The marked option, else the one the producer named, else the first. */
export function recommendedOption(options: readonly string[], named?: string | null): string | null {
  const marked = options.find((o) => RECOMMENDED_SUFFIX.test(o));
  if (marked) return marked;
  const wanted = named?.trim().toLowerCase();
  if (wanted) {
    const hit = options.find((o) => optionLabel(o).toLowerCase() === wanted);
    if (hit) return hit;
  }
  return options[0] ?? null;
}

export function signatureOf(parts: ReadonlyArray<string | null>): string {
  return createHash("sha1").update(parts.map((p) => p ?? "").join("\u0000")).digest("hex").slice(0, 10);
}

export function failingJobs(jobs: readonly JobSummary[]): JobSummary[] {
  return jobs.filter((j) => j.enabled && j.lastRun && FAILED_RUN.has(j.lastRun.status));
}

export interface CollectInput {
  rows: readonly NeedsYouRow[];
  cardOf: (taskId: string) => CardDetail | null;
  jobs: readonly JobSummary[];
}

function sectionOf(row: NeedsYouRow): string {
  if (row.source === "chat") return GROUP_CHATS;
  if (row.source === "entry") return GROUP_WAITING;
  return GROUP_BOARD;
}

export function collectDigestItems(input: CollectInput): DigestItem[] {
  const items: DigestItem[] = [];
  for (const row of input.rows) {
    const card = row.taskId ? input.cardOf(row.taskId) : null;
    const question = card?.question ?? null;
    const options = question?.options ?? [];
    const recommended = options.length ? recommendedOption(options, row.recommended) : (row.recommended ?? null);
    items.push({
      key: row.key,
      source: row.source,
      group: card?.group || sectionOf(row),
      title: row.title,
      question: question?.text ?? null,
      options,
      recommended,
      signature: signatureOf([row.title, question?.text ?? null, ...options]),
      since: row.since,
      due: row.due,
      taskId: row.taskId,
      projectId: card?.projectId ?? null,
      askId: question?.askId ?? null,
    });
  }
  for (const job of failingJobs(input.jobs)) {
    items.push({
      key: `job:${job.id}`, source: "job", group: GROUP_AUTOMATIONS, title: job.name, question: null, options: [],
      recommended: null, signature: signatureOf([job.name, job.lastRun?.status ?? null]), since: null, due: null,
      taskId: null, projectId: null, askId: null,
    });
  }
  return items;
}
