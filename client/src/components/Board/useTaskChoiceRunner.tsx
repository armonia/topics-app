/**
 * What a card's choices DO, once, for every surface that offers them: the row of buttons, the «…», the card's own menu
 * and the two decisions of a card that asks.
 */
import { useState } from 'react';
import { boardApi, isAgentWorking, type BoardTask, type LandingTicket } from '../../lib/board';
import { useConfirm } from '../../hooks/useConfirm';
import { useT } from '../../hooks/useT';
import { sendBackComment, taskChoices, type TaskChoice, type TaskChoiceId } from './taskChoices';
import { forcesChecksGate } from './taskActionWords';

interface RunnerOpts {
  exclude?: TaskChoiceId[];
  /** `true`: the text of `pendingText` left with the choice. */
  onDone: (sentReply?: boolean) => void;
  onError: (message: string) => void;
  onNeedText?: () => void;
  /**
   * IL TESTO GIÀ SCRITTO NEL CAMPO LIBERO DELLA SUPERFICIE, se ce n'è uno.
   *
   * «Rimanda indietro» e il bottone d'invio del campo libero chiamano lo STESSO
   * `POST …/review` con la stessa decisione: la sola differenza era che il
   * primo mandava `comment: undefined`. Quindi chi scriveva l'indicazione e poi
   * premeva il bottone grande — che è quello che il pollice trova per primo, e
   * il cui tooltip dice proprio «scrivi nel campo qui sotto» — rimandava la
   * card all'agente MUTA, con la sua frase ancora nella casella.
   *
   * È una funzione e non una stringa perché la riga si ridisegna a ogni tasto
   * premuto nel campo: leggerlo al click costa un render in meno per carattere.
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

/** Le scelte di questa card e come si eseguono. Una sola copia per le due forme. */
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

  const run = async (choice: TaskChoice) => {
    if (running) return;
    if (choice.needsText) { onNeedText?.(); return; }
    if (choice.id === 'drop' && isAgentWorking(task.dispatchState)) {
      // Archiviare un task con l'agent al lavoro gli taglia il turno, e il turno
      // non torna indietro: si chiede. Su una card ferma la domanda sarebbe rumore.
      const ok = await confirm({
        title: tr('board.choice.archiveRunning.title'),
        confirmLabel: tr('board.choice.archiveRunning.confirm'),
        body: <p>{tr('board.choice.archiveRunning.body')}</p>,
      });
      if (!ok) return;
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
        case 'land': onLanding?.((await boardApi.land(projectId, id, { force: forcesChecks })).landing); break;
        // Rispondere a un task in review = `reject`: il server rimette il task
        // in corso e fa ripartire LO STESSO tab dell'agente. E se nel campo
        // libero c'è già un'indicazione, PARTE CON QUELLA: è la stessa chiamata
        // che faceva il bottone d'invio del campo, quindi lasciarla indietro
        // non era una scelta di disegno, era perderla.
        case 'send-back': await boardApi.review(projectId, id, 'reject', sendBackComment(words)); break;
        // `force` as the drawer does it: the button here already says «Approva
        // comunque» (see `acceptWord` in `taskChoices`), so the click IS the
        // explicit choice the server's gate asks for. Without it the card took
        // a 409 naming an API field to someone with no way to pass it.
        case 'accept': await boardApi.review(projectId, id, 'approve', undefined, { force: forcesChecks }); break;
        // Esce dal giro dell'agente: in corso, con un nome sopra. `in_progress`
        // non è auto-dispatchabile (parte da `todo`) e `dispatch_state` resta di
        // una persona, quindi il reconciler non lo riprende.
        case 'take-over': await boardApi.update(projectId, id, { status: 'in_progress', assignee: 'io' }); break;
        case 'drop': await boardApi.archive(projectId, id); break;
        case 'stop': await boardApi.stop(projectId, id); break;
        // Steer: un commento su un task in corso lo bufferizza il dispatcher e
        // lo consegna all'agente al turno dopo (come Claude Code).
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
    } catch (e) {
      onError(e instanceof Error ? e.message : tr('board.choice.failed', { what: choice.label }));
    } finally {
      setRunning(null);
    }
  };

  return { choices, running, run };
}
