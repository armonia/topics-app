/**
 * WHO MAY RESEND THE CUT TURNS (MACHINE-27). Out of `ripresa-boot.ts`, which
 * only asks: the sweep reads `mayResume` at its start and `sweepRefused` says
 * why it stops, once per change rather than on every five-minute sweep.
 */
import { isQuietMode, quietSkip, resumeRefusal, type ResumeRefusal } from "../../scripts/lib/db/quiet-mode";
import { nudgeResumeSoon } from "./resume-sweep-clock";
import { getPrimaryRole, isThisServerPrimary } from "../../scripts/lib/db/primary-role";

/**
 * This server's answer to "may the cut turns be resent now?": the quiet switch,
 * then the lease when it is configured (`resumeRefusal`). The boot hands it to
 * the sweep as `mayResume`.
 */
export function serverResumeRefusal(): ResumeRefusal | null {
  return resumeRefusal({
    quiet: isQuietMode(),
    leaseConfigured: getPrimaryRole()?.leaseAttached() ?? false,
    isPrimary: isThisServerPrimary,
  });
}

const REASON: Record<ResumeRefusal, string> = {
  quiet: "quiet mode (TOPICS_QUIET=1)",
  not_primary: "the primary lease is configured and this server does not hold it",
};
let last: ResumeRefusal | null = null;

/** True when the sweep must stop before reading anything: no resend, no notice. */
export function sweepRefused(refusal: ResumeRefusal | null): boolean {
  if (refusal && refusal !== last) console.log(`[ripresa] cut turns are not resumed by this server: ${REASON[refusal]}`);
  last = refusal;
  return refusal !== null;
}

const waiting: Array<{ what: string; start: () => unknown }> = [];
const toldWaiting = new Set<string>();

/**
 * The chat wakes (owed answers, process exits, mail, sub-agents, card outcomes,
 * goals) and the paid model readings (daily self-check, backlog triage) spend
 * tokens and write, so they follow the same rule as the resume:
 * started now when it may run, never on a quiet copy, and, on a server whose
 * lease is configured and not held, only once it acquires the lease
 * (`primaryAcquired`). Returns what `start` returned when it ran now.
 */
export function whenResumeAllowed<T>(what: string, start: () => T): T | undefined {
  const refusal = serverResumeRefusal();
  if (refusal === null) return start();
  if (refusal === "quiet") { quietSkip(what); return undefined; }
  if (!toldWaiting.has(what)) {
    toldWaiting.add(what);
    console.log(`[ripresa] ${what}: waiting for this server to hold the primary lease`);
  }
  waiting.push({ what, start });
  return undefined;
}

/** The lease is held (`wirePrimaryLease`): the waiting wakes start, and the cut turns are swept early. */
export function primaryAcquired(): void {
  if (serverResumeRefusal() !== null) return;
  for (const w of waiting.splice(0)) {
    try { w.start(); } catch (err) { console.error(`[ripresa] ${w.what} failed to start:`, err); }
  }
  nudgeResumeSoon();
}
