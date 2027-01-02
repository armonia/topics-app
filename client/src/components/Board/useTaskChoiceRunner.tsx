/**
 * What a card's choices DO, once, for every surface that offers them: the row of buttons, the «…», the card's own menu
 * and the two decisions of a card that asks.
 */
import '../../lib/i18n-board-words';
import { useState } from 'react';
import { boardApi, isAgentWorking, type BoardTask, type LandingTicket } from '../../lib/board';
import { reviewPlaceOf } from '../../lib/reviewPlace';
import { useConfirm } from '../../hooks/useConfirm';
import { useT } from '../../hooks/useT';
import { sendBackComment, taskChoices, type TaskChoice, type TaskChoiceId } from './taskChoices';
import { forcesChecksGate } from './taskActionWords';
import { STAGE_CI } from '../../../../shared/workflow';
import '../../lib/i18n-card-words';
import { taskActionErrorMessage } from './taskActionError';

interface RunnerOpts {
  exclude?: TaskChoiceId[];
  /** `true`: the text of `pendingText` left with the choice. */
  onDone: (sentReply?: boolean) => void;
  onError: (message: string) => void;
  onNeedText?: () => void;
  /**
   * THE TEXT ALREADY IN THE SURFACE'S FREE FIELD, when there is one.
   *
   * The send-back button and the field's own send button call the SAME
   * `POST …/review` with the same decision: the only difference was that the
   * first sent `comment: undefined`. Whoever wrote the note and then pressed the
   * big button, the one a thumb finds first and whose tooltip says to write in
   * the field below, sent the card back MUTE, the sentence still in the box.
   *
   * A function and not a string because the row redraws at every key pressed in
   * the field: read on the click, it costs one render less per character.
   */
  pendingText?: () => string;
  /**
   * The RECEIPT of a queued land (`202`). Whoever does not pick it up will
   * never know how it ended: the land is asynchronous, and the card does not
   * move until the merge is confirmed. Optional only for the surfaces that do
   * not draw land in the row (the drawer excludes it: it has its own button).
   */
  onLanding?: (ticket: LandingTicket) => void;
}

/** The choices of this card and how they run: one copy for every form. */
export function useTaskChoiceRunner(task: BoardTask, { exclude, onDone, onError, onNeedText, pendingText, onLanding }: RunnerOpts) {
  const confirm = useConfirm();
  const tr = useT();
  const [running, setRunning] = useState<TaskChoiceId | null>(null);
  const choices = taskChoices(task, { exclude, t: tr });
  /**
   * The checks gate is only overridden when the button SAYS so. The words
   * («Approva comunque», «Landa comunque») and this `force` come from the same
   * place (`taskActionWords`): were they ever to diverge, the button would
   * promise an exception and the server would answer 409, which is the exact
   * defect this line comes from. Two reasons go through here now, red checks
   * and a CI that gave no verdict; on a card of the BOARD feed the rows do not
   * travel, so the second one only ever shows in the drawer, which has them.
   */
  const forcesChecks = forcesChecksGate(task);

  /** `true` once the action has been taken. `from`: the question whose button this is. */
  const run = async (choice: TaskChoice, from?: { answerTo: string; said: string }): Promise<boolean> => {
    if (running) return false;
    if (choice.needsText) { onNeedText?.(); return false; }
    if (choice.id === 'drop' && isAgentWorking(task.dispatchState)) {
      // Archiving a task whose agent is working cuts its turn, and the turn does
      // not come back: ask. On a card that stands still the question would be noise.
      const ok = await confirm({
        title: tr('board.choice.archiveRunning.title'),
        confirmLabel: tr('board.choice.archiveRunning.confirm'),
        irreversible: true,
        body: <p>{tr('board.choice.archiveRunning.body')}</p>,
      });
      if (!ok) return false;
    }
    setRunning(choice.id);
    const { projectId, id } = task;
    // Only a send-back takes the text of the field with it.
    const words = choice.id === 'send-back' ? pendingText?.() : undefined;
    try {
      switch (choice.id) {
        // The `202` receipt is NOT thrown away: it says whether the land is
        // queued, running or failed, and it is the only thing that separates
        // "about to happen" from "happened". Who DRAWS the band is the caller
        // (card and drawer put it in two different places); here it is handed over.
        case 'land': onLanding?.((await boardApi.land(projectId, id, { force: forcesChecks, ...from })).landing); break;
        // Answering a task in review = `reject`: the server puts it back in
        // progress and restarts THE SAME tab of the agent. A note already in the
        // free field GOES WITH IT: it is the call the field's own button makes,
        // so leaving it behind was losing it, not a design choice.
        case 'send-back': await boardApi.review(projectId, id, 'reject', sendBackComment(words)); break;
        // `force` as the drawer does it: the button here already says «Approva
        // comunque» (see `acceptWord` in `taskChoices`), so the click IS the
        // explicit choice the server's gate asks for. Without it the card took
        // a 409 naming an API field to someone with no way to pass it.
        case 'accept': {
          const now = await boardApi.review(projectId, id, 'approve', undefined, { force: forcesChecks, ...from });
          // The board's merge is off and there is code to merge: the card stays where it is, and nothing would say why.
          if (now.stage !== STAGE_CI && reviewPlaceOf(now)?.section === 'you') { onDone(); onError(tr('board.review.notMerged')); return false; }
          break;
        }
        // Out of the agent's round: in progress, with a name on it. `in_progress`
        // is not dispatched by itself (that starts from `todo`) and `dispatch_state`
        // stays a person's, so the reconciler does not take it back.
        case 'take-over': await boardApi.update(projectId, id, { status: 'in_progress', assignee: 'io' }); break;
        case 'drop': await boardApi.archive(projectId, id); break;
        case 'stop': await boardApi.stop(projectId, id); break;
        // Steer: the dispatcher holds a comment on a task in progress and hands
        // it to the agent at the next turn (as Claude Code does).
        case 'deliver-now':
          await boardApi.comment(projectId, id, tr('board.choice.deliverNow.message'));
          break;
        case 'unblock': await boardApi.update(projectId, id, { blockedByTaskId: null, status: 'todo' }); break;
        case 'unlink': await boardApi.update(projectId, id, { blockedByTaskId: null }); break;
        // The same PATCH the drag to Todo makes: a human putting a card back in
        // Todo is a fresh mandate, and the server resets the attempts on it.
        case 'requeue': await boardApi.update(projectId, id, { status: 'todo' }); break;
      }
      onDone(!!words?.trim());
      return true;
    } catch (e) {
      onError(e instanceof Error ? taskActionErrorMessage(e, tr) : tr('board.choice.failed', { what: choice.label }));
      return false;
    } finally {
      setRunning(null);
    }
  };

  return { choices, running, run };
}
