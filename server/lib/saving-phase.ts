/**
 * THE SAVING PHASE (the hub calls it `risparmio`), read from the usage hub's budgets file.
 *
 * Until the weekly Claude reset, a message a person types by hand in a chat of
 * a NON-WORK project asks once before spending quota. This module is the pure
 * half: is the phase on, which project is this folder, is this word a yes. The
 * door that uses it is `services/saving-hold.ts`.
 *
 * The rules mirror the terminal hook (`quota-reserve-hook.mjs` in the Jarvis
 * install: `savingPhase`, `matchBudget`, `isConfirm`) and `saving-phase.test.ts`
 * pins the same cases, so the two cannot drift apart unnoticed. The file is
 * `~/.config/claude-usage-hub/budgets.json` (`USAGE_HUB_BUDGETS` overrides it):
 *
 *   { "risparmio": { "until": "<ISO instant>" },
 *     "projects": { "<name>": { "match": ["<substring of the folder>"], "priority": "bassa", "label": "..." } } }
 *
 * FAIL OPEN, EVERYWHERE: a file that is missing, unreadable, not JSON or not of
 * this shape means no brake. A config error never stops a person's work.
 *
 * NEVER BLOCKING: the file is stat-ed on each call (microseconds) and parsed
 * only when its mtime or size changed, so a message pays nothing the other
 * 99.9% of the time and an edit of the file is seen on the next message.
 */
import { statSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BudgetEntry { match?: unknown; priority?: unknown; label?: unknown }
export interface BudgetsDoc { risparmio?: unknown; projects?: Record<string, BudgetEntry> } // allow-non-english: key of the shared budgets.json file

/** The words that count as the proceed button when typed in the composer (same list as the hook). */
export const CONFIRM_WORDS: readonly string[] = ["procedi", "si", "sì", "ok", "vai"];

/** Priorities that mean not-work: the hub writes `bassa`; `low` is accepted as its English twin. */
const LOW_LEVELS: ReadonlySet<string> = new Set(["bassa", "low"]);

export function budgetsFile(env: Record<string, string | undefined> = process.env): string {
  return env.USAGE_HUB_BUDGETS || join(homedir(), ".config", "claude-usage-hub", "budgets.json");
}

let cache: { file: string; mtimeMs: number; size: number; doc: BudgetsDoc | null } | null = null;

/** The parsed file, or null when there is nothing usable. Never throws. */
export function readBudgets(file: string = budgetsFile()): BudgetsDoc | null {
  try {
    const st = statSync(file);
    if (cache && cache.file === file && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.doc;
    let doc: BudgetsDoc | null = null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      doc = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as BudgetsDoc) : null;
    } catch { doc = null; }
    cache = { file, mtimeMs: st.mtimeMs, size: st.size, doc };
    return doc;
  } catch {
    cache = null;
    return null;
  }
}

/** @internal Test seam: forget the cached parse. */
export function resetBudgetsCacheForTests(): void { cache = null; }

/** The end of the phase as epoch ms while it is on, null when it is off, expired or unreadable. */
export function savingUntil(doc: BudgetsDoc | null, now: number): number | null {
  const r = doc?.risparmio;
  const until = r && typeof r === "object" ? Date.parse(String((r as { until?: unknown }).until)) : NaN;
  return Number.isFinite(until) && now < until ? until : null;
}

/** Claude Code names project folders after the cwd with `/` and `.` replaced by `-`: the hub's `match` strings are written that way. */
export function sanitizeFolder(folder: string): string {
  return String(folder || "").replace(/[\\/.]/g, "-");
}

/** The first project whose `match` is a substring of the folder, as the hub's `matchBudget` finds it. */
export function matchProject(folder: string | null | undefined, doc: BudgetsDoc | null): { name: string; entry: BudgetEntry } | null {
  if (!folder || !doc?.projects || typeof doc.projects !== "object") return null;
  const dir = sanitizeFolder(folder);
  for (const [name, entry] of Object.entries(doc.projects)) {
    const m = entry?.match;
    if (Array.isArray(m) && m.some((x) => typeof x === "string" && x !== "" && dir.includes(x))) return { name, entry };
  }
  return null;
}

export interface SavingVerdict {
  /** End of the phase, epoch ms. */
  until: number;
  /** The project as the person reads it (`label`, else the hub's name). */
  label: string;
}

/**
 * Does a person's message in a chat of this folder have to ask first? A verdict
 * only when the phase is on AND the folder belongs to a non-work project.
 */
export function savingVerdict(folder: string | null | undefined, now: number = Date.now(), file?: string): SavingVerdict | null {
  const doc = readBudgets(file);
  const until = savingUntil(doc, now);
  if (until === null) return null;
  const hit = matchProject(folder, doc);
  if (!hit || typeof hit.entry.priority !== "string" || !LOW_LEVELS.has(hit.entry.priority)) return null;
  return { until, label: typeof hit.entry.label === "string" && hit.entry.label ? hit.entry.label : hit.name };
}

/** A typed confirm word (`CONFIRM_WORDS`), tolerant of quotes, a final dot or exclamation mark and case. */
export function isConfirmWord(text: string | null | undefined): boolean {
  return CONFIRM_WORDS.includes(String(text ?? "").trim().toLowerCase().replace(/^[«"']+|[«»"'.!\s]+$/g, ""));
}
