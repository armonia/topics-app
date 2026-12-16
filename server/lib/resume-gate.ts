/**
 * WHO MAY RESEND THE CUT TURNS (MACHINE-27). Out of `ripresa-boot.ts`, which
 * only asks: the sweep reads `mayResume` at its start and `sweepRefused` says
 * why it stops, once per change rather than on every five-minute sweep.
 */
import { isQuietMode, resumeRefusal, type ResumeRefusal } from "./quiet-mode";
import { getPrimaryRole, isThisServerPrimary } from "./primary-role";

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
