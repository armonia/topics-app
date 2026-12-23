/**
 * The checks of a pull request's head commit, judged for the wait's wake.
 * GitHub's rollup alone is not enough: it turns FAILURE while other checks are
 * still running, and counts a cancelled optional check like a failed required one.
 */

/** A node of `statusCheckRollup.contexts`: a check run or a legacy commit status. */
export interface CheckContext {
  __typename?: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  databaseId?: number;
  checkSuite?: { app?: { slug?: string } | null; workflowRun?: { event?: string; workflow?: { name?: string } | null } | null } | null;
  context?: string;
  state?: string;
  isRequired?: boolean;
}

export interface ChecksVerdict {
  /** PENDING / EXPECTED while anything is still to come, then SUCCESS, FAILURE, CANCELLED or ERROR; null with no checks. */
  checks: string | null;
  /** The checks that are not green, by name, grouped by outcome and required or not; empty when all are. */
  notes: string;
}

type Outcome = "green" | "running" | "failed" | "cancelled";

const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const NAMES_PER_GROUP = 10;

function outcomeOfCheck(c: CheckContext): Outcome {
  if (c.__typename === "StatusContext") {
    return c.state === "SUCCESS" ? "green" : c.state === "PENDING" || c.state === "EXPECTED" ? "running" : "failed";
  }
  if (c.status !== "COMPLETED") return "running";
  return GREEN.has(c.conclusion ?? "") ? "green" : c.conclusion === "CANCELLED" ? "cancelled" : "failed";
}

/** A head commit keeps the older runs of a check (cancelled by a newer one, say): only the latest speaks. */
function latestRuns(contexts: readonly CheckContext[]): CheckContext[] {
  const latest = new Map<string, CheckContext>();
  for (const c of contexts) {
    const suite = c.checkSuite;
    const key = c.__typename === "StatusContext" ? `status:${c.context}`
      : JSON.stringify([suite?.app?.slug, suite?.workflowRun?.workflow?.name, suite?.workflowRun?.event, c.name]);
    const seen = latest.get(key);
    if (!seen || (c.databaseId ?? 0) >= (seen.databaseId ?? 0)) latest.set(key, c);
  }
  return [...latest.values()];
}

/**
 * The verdict is the required checks' one; with no required check, every check counts.
 * `clean` strips what a check's name must not carry into a chat message.
 */
export function judgeChecks(rollup: string | null, contexts: readonly CheckContext[], clean: (name: string) => string): ChecksVerdict {
  const seen = latestRuns(contexts).map((c) => ({ name: clean(c.name ?? c.context ?? "?"), required: c.isRequired === true, outcome: outcomeOfCheck(c) }));
  const notes: string[] = [];
  for (const outcome of ["failed", "cancelled", "running"] as const) {
    for (const required of [true, false]) {
      const names = seen.filter((c) => c.outcome === outcome && c.required === required).map((c) => c.name);
      if (!names.length) continue;
      const more = names.length > NAMES_PER_GROUP ? ` and ${names.length - NAMES_PER_GROUP} more` : "";
      notes.push(`${outcome === "running" ? "still running" : outcome}, ${required ? "required" : "not required"}: ${names.slice(0, NAMES_PER_GROUP).join(", ")}${more}`);
    }
  }
  const verdict = (checks: string | null): ChecksVerdict => ({ checks, notes: notes.join("; ") });
  if (seen.some((c) => c.outcome === "running")) return verdict("PENDING");
  // A required status that never reported has no context: only the rollup knows it is still awaited.
  if (!seen.length || rollup === "PENDING" || rollup === "EXPECTED") return verdict(rollup);
  const required = seen.filter((c) => c.required);
  const deciding = required.length ? required : seen;
  return verdict(deciding.some((c) => c.outcome === "failed") ? "FAILURE" : deciding.some((c) => c.outcome === "cancelled") ? "CANCELLED" : "SUCCESS");
}
