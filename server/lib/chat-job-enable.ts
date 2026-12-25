/**
 * A person's answer in a chat that switches on named scheduled jobs (SCHED-16).
 *
 * An `ask_user_question` option may carry `enable_job_ids`. The panel lists each job under the option,
 * with its time and recipient, before the click; the person's click switches on those that still are as
 * they were when the question was asked. The agent only names them: its credential never counts.
 */
import type { AskableJobView } from "../../shared/types";

/** At most this many jobs per option: a longer list is no longer something a person reads. */
const MAX_ENABLE_JOB_IDS = 20;

export interface JobSwitchOutcome {
  jobId: string;
  outcome: "switched_on" | "already_on" | "changed" | "not_found" | "refused";
  name?: string;
  reason?: string;
}

/** Bound by the scheduled-jobs router at boot. `askedAt` is when the question was asked, in ms. */
export interface ChatJobs {
  /** What each id is now, for the panel. */
  look(ids: string[], askedAt: number | undefined): AskableJobView[];
  /** Switches on, in the person's name, the jobs that pass the same check `look` runs. */
  switchOn(ids: string[], askedAt: number | undefined, author: string): JobSwitchOutcome[];
}

export function cleanEnableJobIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = raw.flatMap((id) => (typeof id === "string" && id.trim() ? [id.trim()] : []));
  return [...new Set(ids)].slice(0, MAX_ENABLE_JOB_IDS);
}

interface AskOption { label?: unknown; enable_job_ids?: unknown }
interface AskQuestion { question?: unknown; options?: unknown; multiSelect?: unknown }

/**
 * The jobs the answer switches on: those of the options picked. A single choice must BE the label, so
 * words typed by hand that merely contain it switch nothing on.
 */
export function jobsInAnswer(args: unknown, answers: Record<string, unknown>): Array<{ question: string; jobIds: string[] }> {
  let parsed = args;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return []; }
  }
  const questions = (parsed as { questions?: unknown } | null | undefined)?.questions;
  if (!Array.isArray(questions)) return [];
  return (questions as AskQuestion[]).flatMap((q) => {
    if (typeof q?.question !== "string" || !Array.isArray(q.options)) return [];
    const answer = answers[q.question];
    if (typeof answer !== "string" || !answer) return [];
    const picked = (label: string) => answer === label || (q.multiSelect === true && `, ${answer}, `.includes(`, ${label}, `));
    const jobIds = cleanEnableJobIds((q.options as AskOption[])
      .flatMap((o) => (typeof o?.label === "string" && Array.isArray(o.enable_job_ids) && picked(o.label) ? o.enable_job_ids : [])));
    return jobIds.length ? [{ question: q.question, jobIds }] : [];
  });
}

const WHY = {
  changed: "cambiato dopo la domanda", // allow-italian: line shown in the chat
  not_found: "lavoro inesistente", // allow-italian: line shown in the chat
} as const;

/** The line added under the answer: what was switched on, what was not and why. */
export function switchNote(outcomes: JobSwitchOutcome[]): string {
  const name = (o: JobSwitchOutcome) => o.name ?? o.jobId.slice(0, 8);
  const on = outcomes.filter((o) => o.outcome === "switched_on" || o.outcome === "already_on").map(name);
  const off = outcomes.flatMap((o) => (o.outcome === "changed" || o.outcome === "not_found" || o.outcome === "refused"
    ? [`${name(o)} (${o.outcome === "refused" ? o.reason : WHY[o.outcome]})`] : []));
  return [
    on.length ? `Accesi: ${on.join(", ")}` : "", // allow-italian: line shown in the chat
    off.length ? `NON accesi: ${off.join(", ")}` : "", // allow-italian: line shown in the chat
  ].filter(Boolean).join(". ");
}
