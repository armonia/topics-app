/**
 * A CARD WHOSE PULL REQUEST ENTERED MAIN IS DONE, WHATEVER COLUMN IT SITS IN.
 *
 * On 18/12 card 5f72fa4e had its land declared failed and went back to its agent, while GitHub's
 * merge queue merged its PR #4097 into main (0ca07234f8). Nothing on the board asked GitHub again:
 * the card stayed "in progress" with its land "unlanded", and closing it took an agent round and a
 * second approval for work already on main.
 *
 * This pass asks GitHub, for every open card that delivered a branch (and every card whose land is
 * marked "unlanded"), about the branch's newest pull request. MERGED into the default branch: the
 * landing is witnessed as `landed`, the thread names the commit on main, and the card closes as done.
 * Open, closed or GitHub silent: the card is left exactly as it was.
 */
import type { Got } from "./ci-evidence";
import { mergedOnGithub, type CardPullRequest, type CardPullRequestReader } from "./card-pull-request";

export interface MergedPrCandidate {
  id: string;
  status: string;
  landingState: string | null;
  /** The branch the card delivered (or carried to another machine). */
  branch: string;
  /** The checkout whose origin answers for the branch. */
  repoPath: string;
  /** The board the card belongs to, for the frame that redraws it. */
  projectId?: string;
}

/** What closing needs from the task service: the same doors the land uses. */
export interface MergedPrSettleSvc {
  recordLandingState(a: { taskId: string; state: "landed"; checkedAt: string; witnessed?: boolean }): unknown;
  addComment(a: { taskId: string; author: string; kind?: "service"; content: string }): unknown;
  settleLanded(a: { taskId: string; by?: string; reason: string }): { status: string } | null;
}

const COLUMN: Record<string, string> = { in_progress: "in lavorazione", review: "in review", todo: "da fare", done: "fatta" };

/** Closes one card on a merged pull request: landing witnessed, the main commit in the thread, done. */
export function closeCardMergedOnGithub(svc: MergedPrSettleSvc, card: MergedPrCandidate, pr: CardPullRequest & { mergeCommit: string }, now = () => new Date().toISOString()): { status: string } | null {
  const which = pr.number ? `La PR #${pr.number}` : `La PR di \`${card.branch}\``;
  const was = [COLUMN[card.status] ?? card.status, card.landingState === "unlanded" ? "land «unlanded»" : null].filter(Boolean).join(", ");
  svc.recordLandingState({ taskId: card.id, state: "landed", checkedAt: now(), witnessed: true });
  svc.addComment({
    taskId: card.id, author: "system", kind: "service",
    content: `${which} è entrata su main: commit \`${pr.mergeCommit}\`${pr.mergedAt ? ` (${pr.mergedAt})` : ""}. La card si chiude come fatta (era ${was}).`,
  });
  return svc.settleLanded({ taskId: card.id, by: "system", reason: `landed: pull request merged into main (${pr.mergeCommit})` });
}

/** One GitHub question per card; only a MERGED answer changes anything. */
export async function settleMergedPullRequests(deps: {
  cards: MergedPrCandidate[];
  readPullRequest: CardPullRequestReader;
  onMerged(card: MergedPrCandidate, pr: CardPullRequest & { mergeCommit: string }): void;
}): Promise<{ merged: number; open: number; unknown: number }> {
  const out = { merged: 0, open: 0, unknown: 0 };
  for (const card of deps.cards) {
    const got = await deps.readPullRequest(card.repoPath, card.branch)
      .catch((e: unknown): Got<CardPullRequest | null> => ({ ok: false, error: String(e) }));
    if (!got.ok) { out.unknown += 1; continue; }
    if (mergedOnGithub(got)) { out.merged += 1; deps.onMerged(card, got.value); continue; }
    out.open += 1;
  }
  return out;
}
