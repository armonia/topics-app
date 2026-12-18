/**
 * The leaf helpers of the machine probes: the run result, the sentence cap and
 * why a command gave no answer. Kept apart from `machine-security.ts` so the
 * optional health probes (`machine-health-probes.ts`), which that module calls,
 * can use them without an import cycle. Re-exported from `machine-security.ts`.
 */

/** Maximum length of a check sentence (file contract). */
export const DETAIL_MAX = 60;

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The command does not exist on this machine. */
  missing: boolean;
}

/** Cuts a sentence to the contract maximum, with an ellipsis. */
export function clip(text: string, max = DETAIL_MAX): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Why a command gave no answer, in a sentence. */
export function whyNoAnswer(r: RunResult): string {
  if (r.missing) return "comando non disponibile";
  if (r.timedOut) return "nessuna risposta in tempo";
  if (/permission denied|not permitted|operation not permitted|must be root|need to be root|access is denied|accesso negato/i.test(r.stderr)) return "permessi insufficienti";
  return "lettura non riuscita";
}
