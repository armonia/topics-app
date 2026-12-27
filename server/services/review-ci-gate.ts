/**
 * THE PULL REQUEST CI BEFORE AN AUTOMATIC REVIEWER. A board with no commands of
 * its own has no verdict to hold the review back, and a reviewer spent on a red,
 * conflicting or unfinished CI only reads what GitHub already said. So the CI of
 * the delivered commit is read first: the reviewer starts on green.
 *
 * The wait ends: it is counted from the moment the card entered review, which is
 * stored on the card and survives a restart.
 */
import { CI_E2E_DEADLINE_MS } from "./ci-evidence";
import { judgeRollup } from "./pr-checks-reread";
import { sameCommit } from "./reconciler/decide";
import type { ReviewCi } from "./reconciler/types";
import { SCHEDULED_BOUNCE_NOTE } from "./red-bounce";

export type { ReviewCi };

/** A workflow that has not reported a single check by now did not start. */
export const REVIEW_CI_NEVER_STARTED_MS = 15 * 60_000;
/** A run still going after this long is stuck: the same ceiling as the e2e evidence. */
export const REVIEW_CI_DEADLINE_MS = CI_E2E_DEADLINE_MS;

type Run = (argv: string[], cwd: string) => Promise<{ code: number; out: string }>;

/** Head of the one note a card carries about this gate: each new one replaces it. */
export const REVIEW_CI_NOTE_PREFIX = "CI della PR:"; // allow-italian: user-facing board comment
export const REVIEW_CI_UNREAD_NOTE = `${REVIEW_CI_NOTE_PREFIX} non letta (nessuna PR aperta o GitHub non risponde). La revisione parte senza.`; // allow-italian: user-facing board comment
export const reviewCiExpiredNote = (why: string): string =>
  `${REVIEW_CI_NOTE_PREFIX} attesa scaduta, il revisore non parte (${why}). Guarda la CI: se diventa verde la revisione parte da sola, altrimenti decide una persona.`; // allow-italian: user-facing board comment

/** What the author reads when the pull request CI is red and no reviewer was started. */
export const ciRedMessage = (commit: string, check: string): string =>
  `${SCHEDULED_BOUNCE_NOTE}. The pull request CI is red on \`${commit.slice(0, 8)}\`: check \`${check}\`.\n\nFix it on your branch, commit, push and put the card back in review.`;

/** The job that runs a pull request's unit tests, and the one that succeeds only when every blocking job did. */
const UNIT_EVIDENCE_CHECKS = ["pr-unit", "verdict"];

export async function readReviewCi(a: { repo: string; branch: string; commit: string; since: string | null | undefined; now: number; run: Run }): Promise<ReviewCi> {
  let pr: { state?: string; mergeable?: string; headRefOid?: string; statusCheckRollup?: Parameters<typeof judgeRollup>[0] | null };
  try {
    const got = await a.run(["gh", "pr", "view", a.branch, "--json", "state,mergeable,headRefOid,statusCheckRollup"], a.repo);
    if (got.code !== 0) return { kind: "unread" };
    pr = JSON.parse(got.out);
  } catch {
    return { kind: "unread" };
  }
  if (pr.state === "MERGED") return { kind: "go" };
  if (pr.mergeable === "CONFLICTING") return { kind: "go", conflict: true };
  if (pr.state !== "OPEN") return { kind: "unread" };

  const waited = a.now - Date.parse(a.since ?? "");
  const wait = (why: string, limit: number): ReviewCi =>
    // A card with no readable entry time cannot prove its wait ends: it counts as over.
    waited < limit ? { kind: "waiting", why } : { kind: "expired", why };

  // Checks of another head say nothing about what was delivered.
  if (!sameCommit(pr.headRefOid, a.commit)) return wait("the pull request head is not the delivered commit", REVIEW_CI_DEADLINE_MS);
  const rollup = pr.statusCheckRollup ?? [];
  if (!rollup.length) {
    const flows = await a.run(["git", "ls-tree", "--name-only", a.commit, ".github/workflows/"], a.repo).catch(() => null);
    if (flows?.code === 0 && !flows.out.trim()) return { kind: "go" };
    return wait("no check has started", REVIEW_CI_NEVER_STARTED_MS);
  }
  const verdict = judgeRollup(rollup);
  if (verdict.kind === "red") return { kind: "red", name: verdict.name };
  if (verdict.kind !== "green") return wait("the checks have not concluded", REVIEW_CI_DEADLINE_MS);
  // A green rollup alone proves no test ran: another repository may only lint, and a skipped job counts as green.
  const unitRan = UNIT_EVIDENCE_CHECKS.every((name) => rollup.some((c) => c.name === name && c.conclusion?.toUpperCase() === "SUCCESS"));
  return unitRan ? { kind: "go", unitRan: true } : { kind: "go" };
}
