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
 * Open, closed or GitHub silent, or a commit of the branch still outside main: the card is left as it was.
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
  /** The commit the card delivered (or carried): the head a pull request of this card must have had. */
  deliveryCommit?: string | null;
  /** When the card was last reopened; a merge after it is the work done since. */
  reopenedAt?: string | null;
}

/** What closing needs from the task service: the same doors the land uses. */
export interface MergedPrSettleSvc {
  recordLandingState(a: { taskId: string; state: "landed"; checkedAt: string; witnessed?: boolean }): unknown;
  addComment(a: { taskId: string; author: string; kind?: "service"; content: string }): unknown;
  settleLanded(a: { taskId: string; by?: string; reason: string }): { status: string } | null;
}

/**
 * The merged pull request is this card's work, not an older round on the same branch name: its head is
 * the card's delivered commit, or it merged after the card's last reopening; a merge before the
 * last reopening never counts, even on the same head. A card reopened on an old
 * branch (bf32e03e, PR #4095) must not be closed by the merge of the round before.
 */
export function mergedPrIsCards(card: Pick<MergedPrCandidate, "deliveryCommit" | "reopenedAt">, pr: Pick<CardPullRequest, "headRefOid" | "mergedAt">): boolean {
  const reopened = card.reopenedAt ? Date.parse(card.reopenedAt) : NaN;
  const merged = pr.mergedAt ? Date.parse(pr.mergedAt) : NaN;
  // Reopened after this merge: the card was sent back for more work, so the merge closes nothing, whatever the head.
  if (Number.isFinite(reopened) && Number.isFinite(merged) && merged <= reopened) return false;
  if (card.deliveryCommit && pr.headRefOid && pr.headRefOid === card.deliveryCommit) return true;
  return Number.isFinite(reopened) && Number.isFinite(merged) && merged > reopened;
}

const COLUMN: Record<string, string> = { in_progress: "in lavorazione", review: "in review", todo: "da fare", done: "fatta" };

/** Closes one card on a merged pull request: landing witnessed, the main commit in the thread, done. */
export function closeCardMergedOnGithub(svc: MergedPrSettleSvc, card: MergedPrCandidate, pr: CardPullRequest & { mergeCommit: string }, now = () => new Date().toISOString()): { status: string } | null {
  const which = pr.number ? `La PR #${pr.number}` : `La PR di \`${card.branch}\``;
  const was = [COLUMN[card.status] ?? card.status, card.landingState === "unlanded" ? "land «unlanded»" : null].filter(Boolean).join(", ");
  // Close first: a card the board keeps open (a step still open under it) gets neither the mark nor the comment.
  const closed = svc.settleLanded({ taskId: card.id, by: "system", reason: `landed: pull request merged into main (${pr.mergeCommit})` });
  if (!closed || closed.status !== "done") return closed;
  svc.recordLandingState({ taskId: card.id, state: "landed", checkedAt: now(), witnessed: true });
  svc.addComment({
    taskId: card.id, author: "system", kind: "service",
    content: `${which} è entrata su main: commit \`${pr.mergeCommit}\`${pr.mergedAt ? ` (${pr.mergedAt})` : ""}. La card si chiude come fatta (era ${was}).`,
  });
  return closed;
}

/** One GitHub question per card; only a MERGED answer changes anything. */
export async function settleMergedPullRequests(deps: {
  cards: MergedPrCandidate[];
  readPullRequest: CardPullRequestReader;
  onMerged(card: MergedPrCandidate, pr: CardPullRequest & { mergeCommit: string }): void;
  /** A commit of the card's branch that is not on main (null = none, undefined = cannot tell). */
  outsideMain(card: MergedPrCandidate): Promise<string | null | undefined>;
}): Promise<{ merged: number; open: number; unknown: number }> {
  const out = { merged: 0, open: 0, unknown: 0 };
  for (const card of deps.cards) {
    const got = await deps.readPullRequest(card.repoPath, card.branch)
      .catch((e: unknown): Got<CardPullRequest | null> => ({ ok: false, error: String(e) }));
    if (!got.ok) { out.unknown += 1; continue; }
    if (mergedOnGithub(got) && mergedPrIsCards(card, got.value)) {
      // The pull request entered main; the card closes only if the whole branch did.
      const outside = await deps.outsideMain(card).catch(() => undefined);
      if (outside === undefined) { out.unknown += 1; continue; }
      if (outside === null) { out.merged += 1; deps.onMerged(card, got.value); continue; }
    }
    out.open += 1;
  }
  return out;
}
