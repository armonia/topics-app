/**
 * What the land routes know about a card in review and no row holds, handed to the card mapper
 * (`services/tasks/review-signals.ts`): open turns, queued measures, lands that fell, a red main.
 */
import { registerReviewSignals, type ReviewedCard } from "../services/tasks/review-signals";
import { sameCommit } from "../../shared/land-stops";
import type { TasksCore } from "./tasks-scope";

export interface ReviewSignalSources {
  db: TasksCore["db"];
  opts: TasksCore["opts"];
  /** A land of this card is queued, running or in the CI lane. */
  landInFlight(projectId: string, taskId: string): boolean;
  autoLander: { offeredCommit(taskId: string): string | null; isWaiting(taskId: string): boolean };
  nodeMeter: { isMeasuring(taskId: string): boolean; isQueued(taskId: string): boolean };
  reviewSweep: { unmeasuredInReview(card: ReviewedCard): boolean; isMeasuring(taskId: string): boolean; willMeasure(taskId: string, commit: string): boolean };
}

export function wireReviewSignals({ db, opts, landInFlight, autoLander, nodeMeter, reviewSweep }: ReviewSignalSources) {
  /** Boards whose main was red at the last reading. In memory: after a restart the first land asked reads it again. */
  const redMain = new Set<string>();
  // The clock that measures a card with no verdict runs only where the host wired it.
  const sweeps = !!opts?.onAutoLand;

  const checksQueued = (card: ReviewedCard): boolean => {
    if (nodeMeter.isMeasuring(card.id) || nodeMeter.isQueued(card.id) || reviewSweep.isMeasuring(card.id)) return true;
    return sweeps && reviewSweep.unmeasuredInReview(card) && reviewSweep.willMeasure(card.id, card.deliveryCommit!);
  };

  registerReviewSignals(db, {
    sessionLive: (sessionKey) => opts?.hasLiveTurn?.(sessionKey) === true,
    checksQueued,
    landFell: (card) => {
      const offered = autoLander.offeredCommit(card.id);
      return !!offered && sameCommit(offered, card.deliveryCommit) && !autoLander.isWaiting(card.id) && !landInFlight(card.projectId, card.id);
    },
    mainRed: (projectId) => redMain.has(projectId),
  });

  return {
    noteMain(projectId: string, red: boolean): void {
      if (red) redMain.add(projectId);
      else redMain.delete(projectId);
    },
    /** Reads again only the mains known red: they turn green with nobody asking for a land. */
    async refreshRedMains(isRed: (projectId: string) => Promise<boolean>): Promise<void> {
      for (const projectId of [...redMain]) {
        if (!await isRed(projectId).catch(() => true)) redMain.delete(projectId);
      }
    },
  };
}
