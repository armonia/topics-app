/**
 * WHAT HAPPENS TO AN `unpushed` CARD WHEN MAIN REACHES ORIGIN.
 *
 * Pushing main says nothing about each card: the local main may have lost a
 * card's merge in the meantime (card dfcd88d4 was marked landed with its 25
 * files only on a local branch). So the verdict is asked per card, of the
 * published main: the delivery commit, or the land's own `merge task <id>`,
 * must be an ancestor of `origin/main`. Yes: landed, and the card closes.
 * No: unlanded, with a note saying so. Git unable to answer: left alone.
 * A card still open closes only with the whole of its branch on main.
 */
import { spawnCapped } from "./ci-evidence";
import { outsidePublishedMain } from "./branch-outside-main";
import { commitIsAncestor, publishedMainRef } from "../../scripts/lib/git/branch-status";
import { landedMergeRange } from "./task-diff-range";

export interface UnpushedCard {
  id: string;
  deliveryCommit: string | null;
  /** The delivery branch of a card not done yet; empty for a closed one. */
  openBranch?: string | null;
}

export interface UnpushedSettleDeps {
  repo: string;
  cards: UnpushedCard[];
  onLanded(card: UnpushedCard): void;
  onUnlanded(card: UnpushedCard): void;
  /** The delivery is on main but its branch has `commit` that is not. */
  onRest(card: UnpushedCard, commit: string): void;
}

/** `true` = on the published main, `false` = verifiably not, `null` = cannot tell. */
export async function isOnPublishedMain(repo: string, card: UnpushedCard, mainRef: string): Promise<boolean | null> {
  if (card.deliveryCommit) {
    const ancestor = await commitIsAncestor(repo, card.deliveryCommit, mainRef);
    if (ancestor === true) return true;
    if (ancestor === null && !(await landedMergeRange(repo, card.id, { mainRef }).catch(() => null))) return null;
  }
  const merge = await landedMergeRange(repo, card.id, { mainRef }).catch(() => null);
  return merge ? true : false;
}

export async function settleUnpushedCards(deps: UnpushedSettleDeps): Promise<{ landed: number; unlanded: number; unknown: number }> {
  const out = { landed: 0, unlanded: 0, unknown: 0 };
  const mainRef = await publishedMainRef(deps.repo);
  for (const card of deps.cards) {
    const verdict = await isOnPublishedMain(deps.repo, card, mainRef);
    if (verdict === true) {
      const rest = card.openBranch
        ? await outsidePublishedMain(spawnCapped, deps.repo, card.openBranch, card.deliveryCommit).catch(() => undefined)
        : null;
      if (rest === undefined) out.unknown += 1;
      else if (rest === null) { out.landed += 1; deps.onLanded(card); }
      else { out.unlanded += 1; deps.onRest(card, rest); }
    }
    else if (verdict === false) { out.unlanded += 1; deps.onUnlanded(card); }
    else out.unknown += 1;
  }
  return out;
}
