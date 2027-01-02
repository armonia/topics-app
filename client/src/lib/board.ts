/**
 * board.ts — client API + types for the Kanban board (human surface).
 *
 * Talks to the project-scoped `/api/boards/:projectId/...` endpoints
 * (server/routes/tasks.ts, actor="human"). Porta il proprio fetch wrapper, così
 * non si accoppia al resto di lib/api.ts; il contratto e l'identità della board
 * arrivano invece da `shared/board.ts`. The AGENT surface (`/api/sessions/...`)
 * is driven by MCP, not from here.
 */

// Il contratto della board sta in `shared/board.ts`, dichiarato UNA volta e
// letto dai due lati del filo: `export … from` ri-esporta ma non porta i nomi
// in scope locale, e qui sotto servono, quindi l'import gemello non è ridondante.
export { MAX_FANOUT, TASK_STATUSES, PARKED_STOPPED, PARKED_WAITED_OUT, ciVerdictMissing, isAgentWorking, isThreadSpeech, parseStatusEvent, hasPlanApproveOption, parseQuestionBlock, showsLandingDebt, showsDeployProposal, splitDeliverySummary } from '../../../shared/board';
import type { MachinePayment } from '../../../shared/usage-amount';
// The board's columns (`shared/workflow.ts`): which ones, and which a card is in.
import type { CardWorkFields } from '../../../shared/work-measure';
import type { BoardWorkflow, WorkflowRules, WorkflowRulesRow } from '../../../shared/workflow';
export { STAGE_CI, WORKFLOW_COLUMNS, columnOfTask } from '../../../shared/workflow';
/** `GET /boards/:id/workflow`: the columns (the same for every board) plus the rules. */
export interface BoardWorkflowView extends BoardWorkflow {
  /** The CI switch and the board's paths a person must look at, resolved; `ownRules` = this board's row. */
  rules?: WorkflowRules;
  ownRules?: WorkflowRulesRow | null;
}
export { personPathsFromText, personPathsToText } from '../../../shared/workflow';
// Il tetto globale di concorrenza: estremi, arrotondamento e formula del numero
// EFFETTIVO. Stessa cartella condivisa e stesso motivo del resto: il dispatcher
// applica questo calcolo, il pannello impostazioni della board lo scrive sotto
// gli occhi di una persona, e due copie inizierebbero a dire numeri diversi.
export { GLOBAL_CAP_MIN, GLOBAL_CAP_MAX, GLOBAL_CAP_OFF, clampGlobalCap, effectiveDispatchCap } from '../../../shared/board';
export {
  CHECKS_MEM_FLOOR_MIN_GB, CHECKS_MEM_FLOOR_MAX_GB,
  checksMemFloorGB, checksMemFloorIsOff,
} from '../../../shared/checks-memory-floor';
export type { GlobalDispatchCap } from '../../../shared/board';
export type { TaskSessionPeek } from '../../../shared/task-session-peek';
// The OTHER way to say "enough" (KANBAN-75): the brake that measures what
// Topics is taking of this computer instead of counting agents. The mode, the
// budget and the colour of the live reading come from the same shared file the
// dispatcher applies them from, so the slider can never show a percentage the
// gate does not use.
export {
  capMode, livePressureBand,
  budgetShare, BUDGET_SHARE_MIN, BUDGET_SHARE_MAX,
} from '../../../shared/board';
export type { DispatchCapMode, ThresholdBand, GlobalCapPatch } from '../../../shared/board';
// The comparison the SERVER matches a picked option with, and the one reserved
// label the client has to recognise by name. The board de-duplicates an agent's
// quick reply against the button beside it, and once the buttons became
// translatable it could no longer do that by comparing its own label (see
// `Board/taskChoices.ts`). The other three reserved labels stay server-side:
// they are matched, never drawn.
export { normalizeActionLabel, LAND_ACTION_LABEL } from '../../../shared/board';
// The exit code that says NOT MEASURED. The drawer reads it because a row
// stored before `notMeasured` existed carries only the code, and `exit 97` on
// screen sends whoever reviews looking for a failure that is not there.
export { NOT_MEASURED_EXIT } from '../../../shared/board';
// How many check slots a board has. The settings panel wrote `/5` by hand and
// the cap has been six since 12/08/2026, so the counter next to the field read
// "6/5" on a board declaring six checks.
export { MAX_CHECKS } from '../../../shared/board';
export type {
  TaskStatus, TaskComment, CardComment, ReviewCheck, CheckRun, BoardSettings, BoardSettingsPatch, DispatchCapacity, DispatchAdmission, BlockerRef,
  LandingTicket,
  SubtaskWork, QueueReason, QueueTone,
} from '../../../shared/board';
// Le etichette: stessa cartella condivisa, stesso vocabolario chiuso. Il client
// non ne tiene una copia — un'etichetta in più qui e non lì è un filtro che non
// filtra niente, sullo stesso modello di `BoardSettings`.
export { CLOSER_LABELS, KIND_LABELS } from '../../../shared/task-labels';
export type { TaskLabel, TaskLabelRow } from '../../../shared/task-labels';
import type { CheckStep } from '../../../shared/check-steps';
import type { ChannelKind, ChannelPlace } from '../../../shared/channel-origin';
import type { TaskLabel, TaskLabelRow } from '../../../shared/task-labels';
import type {
  TaskStatus, TaskComment, CardComment, CheckRun, BoardSettings, BoardSettingsPatch, DispatchCapacity, BlockerRef, LandingTicket, SubtaskWork,
  QueueReason, DispatchCapMode, GlobalCapPatch,
} from '../../../shared/board';
// Who spoke on a comment. The stored `author` is an identity, so the label a
// person reads is derived from it, on the same rule the server uses. Keeping a
// second rule in the client is how the card and the thread would start
// disagreeing about who said something.
export { commentAuthorLabel } from '../../../shared/comment-author';
// Il tentativo di un fan-out: stesso contratto del server, stessa cartella condivisa.
// Passa solo `attemptHasWork`, che è un predicato e non ha lingua. Il diffstat
// (`formatAttemptStat`) NON passa più di qui: la UI lo vuole tradotto, e la sua
// versione con dizionario vive in `components/Board/format.ts` (`attemptStat`).
// Quella in `shared/` resta al server, che con essa scrive il confronto nel
// thread del task.
export { attemptHasWork } from '../../../shared/task-attempt';
// Solo `TaskAttempt` passa di qui (la board lo importa da questo modulo).
// `AttemptState` si prende da `shared/task-attempt`, dov'è dichiarato ed è già
// da lì che lo importa chi lo usa (il servizio lato server).
export type { TaskAttempt } from '../../../shared/task-attempt';
import type { TaskAttempt } from '../../../shared/task-attempt';
import type { BoardFamilyLink } from '../../../shared/project-family';
import { coalescedFetch } from './coalesceFetch';
import { uiGet, uiPutDebounced } from './boardDraftsIO';
import { serverHttpBase, apiFetch } from './shell/net';
import type { GestureInit } from './shell/personGesture';
import type { CardOwnership, Step, StepChoices, StepOwner } from '../../../shared/step-owners';
import type { CardReviewPlace } from '../../../shared/review-place-field';
import type { AskKind, CardAsks } from '../../../shared/open-questions';
import type { DiffRevs } from '../../../shared/diff-revs';
import type { ChangeSet, ChangeSetFile } from '../../../shared/change-set';

/**
 * Reserved board id for tasks created WITHOUT a project (work spanning several
 * projects, or not decided yet). They live on the global board; the dispatcher
 * ignores them until a human assigns a real project via "Sposta su…".
 */
export const UNASSIGNED_PROJECT_ID = '_none';

/**
 * Virtual board id for "project: Auto" — the server resolves the real board
 * from a known project name mentioned in the task text (unique hit), falling
 * back to UNASSIGNED_PROJECT_ID when none/ambiguous.
 */
export const AUTO_PROJECT_ID = '_auto';

/**
 * A project-less "Auto" task is routed server-side to a scaffolded catch-all
 * board (workspace/generale → id "generale-<hash>") so it can actually DISPATCH
 * — the dispatcher only ticks real boards. But on the UI that "generale" name is
 * noise (the user wants no such label), so the board treats a catch-all task
 * exactly like UNASSIGNED_PROJECT_ID: no project chip. Mirrors the server's
 * join(workspaceDir, "generale"); a real top-level project literally named
 * "generale" is reserved for the catch-all by convention.
 */
export const isCatchAllProjectId = (projectId: string): boolean =>
  /^generale-[a-z0-9]+$/.test(projectId);

/** No user-facing project: unassigned OR the catch-all — both render with no chip. */
export const isProjectlessId = (projectId: string): boolean =>
  projectId === UNASSIGNED_PROJECT_ID || isCatchAllProjectId(projectId);

/**
 * The targets of "Move to…" in a card's drawer: the board of the cards without
 * a project first, then the real projects (KANBAN-144). A card leaves a
 * project for «no project» with the same gesture that brings it into one.
 * `null` (the project index still loading) stays `null`: the picker shows its
 * spinner instead of a list with one row.
 */
export const projectMoveTargets = (
  projects: BoardProjectRef[] | null,
  noProjectName: string,
): BoardProjectRef[] | null =>
  projects === null ? null : [{ projectId: UNASSIGNED_PROJECT_ID, name: noProjectName, path: '' }, ...projects];

/**
 * The caller's translate function. The chip builders below are PURE (no React,
 * no locale of their own): the words live in the catalogues and whoever renders
 * hands its `tr` over, the way `taskChoices` already takes its `t`. Declared
 * once in `shared/`, where the queue-reason writer already needed it.
 */
export type { Translate } from '../../../shared/queue-reason-text';
import type { Translate } from '../../../shared/queue-reason-text';

// The status words live once, next to the columns they name.
export { STATUS_COLUMN_LABEL as STATUS_LABEL } from '../../../shared/workflow';

/**
 * La misura a cui va reso il glifo di stato (`StatusIcon`), in pixel.
 *
 * Vive QUI — nel modulo puro che sia il glifo sia l'aritmetica della riga
 * «Board» in sidebar importano già — e non accanto al disegno, perché serve a
 * due parti che non si vedono fra loro: chi disegna (`viewBox="0 0 16 16"`) e
 * chi deve riservargli spazio (`countWidth` in `boardProjectChips`). Erano due
 * numeri scritti a mano in due file, e sono già stati d'accordo per sbaglio una
 * volta di troppo: quando il glifo è passato da 12 a 14 l'aritmetica è rimasta
 * indietro, e la riga ha sbordato finché qualcuno non l'ha misurata.
 *
 * 14 è anche `ROW_GLYPH` (lib/selectionStyles), cioè la misura di OGNI glifo di
 * riga dell'app: «tutte le icone dovrebbero avere formato standard». I due
 * numeri non sono importati l'uno dall'altro di proposito — vivono in due
 * sistemi (il disegno di un glifo, la griglia della sidebar) che possono
 * legittimamente separarsi — ma finché coincidono è perché devono.
 */
export const STATUS_GLYPH_PX = 14;

/**
 * Perché il sistema ha portato in review un task che l'agente non ha consegnato.
 * Cause diverse = decisioni diverse per il reviewer — perciò testi diversi e non
 * un generico "chiuso dal sistema".
 */
export const SYSTEM_DELIVERY_REASON: Record<'retries_exhausted' | 'model_refused' | 'fanout' | 'parked_children' | 'pr_closed', string> = {
  retries_exhausted: 'board.systemDelivery.retriesExhausted',
  model_refused: 'board.systemDelivery.modelRefused',
  fanout: 'board.systemDelivery.fanout',
  parked_children: 'board.systemDelivery.parkedChildren',
  pr_closed: 'board.systemDelivery.prClosed',
};

/** Il testo giusto per una consegna di sistema, causa nota o meno. */
export function systemDeliveryNote(reason: BoardTask['deliveredReason'], tr: Translate): string {
  return tr(reason ? SYSTEM_DELIVERY_REASON[reason] : 'board.systemDelivery.unknown');
}

/** Etichetta corta per la chip sulla card (la prosa lunga è nel title). */
/**
 * `retries_exhausted` dice «turni finiti», NON «non consegnato».
 *
 * Questo chip si monta solo quando `senzaConsegna` e' falso — cioe' quando il
 * lavoro C'E' per costruzione: il caso davvero vuoto ha gia' il suo chip
 * (`reviewEvidence().kind === 'empty'`) che sopprime questo. Con la vecchia
 * parola, misurato il 18/08 su `0a17739e`, la riga chip diceva contemporaneamente
 * «non consegnato», «9 file +759 −21» e «checks verdi» — tre affermazioni, due
 * delle quali smentivano la prima, a quattro pixel di distanza. I 9 file sono
 * veri: `git diff --shortstat main...topics/tame-crane` li conferma.
 *
 * Il tooltip diceva gia' la cosa giusta («ce l'ha portato il sistema a fine
 * turno»), ma su una card si legge l'ETICHETTA, e su touch il tooltip non
 * esiste. Il segnale che vale — «nessun agente ha dichiarato di aver finito» —
 * resta intero: cambia la parola, non il chip.
 */
const SYSTEM_DELIVERY_CHIP: Record<'retries_exhausted' | 'model_refused' | 'fanout' | 'parked_children' | 'pr_closed', string> = {
  retries_exhausted: 'board.systemDelivery.chip.retriesExhausted',
  model_refused: 'board.systemDelivery.chip.modelRefused',
  fanout: 'board.systemDelivery.chip.fanout',
  parked_children: 'board.systemDelivery.chip.parkedChildren',
  pr_closed: 'board.systemDelivery.chip.prClosed',
};

/**
 * «Questo non l'ha consegnato l'agent»: cosa scriverci sulla card, o `null` se
 * la consegna è vera.
 *
 * Funzione pura come `blockedByChip` e `reopenedChip`, e per lo stesso motivo:
 * il chip esisteva dal 29/07 ma viveva dentro il JSX della card, dove un test
 * unitario non lo raggiunge e il drawer non lo riusa.
 *
 * Vale solo in `review`, dove la domanda è «cosa guardo?». Su una card chiusa
 * sarebbe archeologia, e il drawer conserva comunque il fatto per esteso.
 */
export function systemDeliveryChip(
  task: Pick<BoardTask, 'status' | 'deliveredBy' | 'deliveredReason'>,
  tr: Translate,
): { label: string; title: string } | null {
  if (task.status !== 'review' || task.deliveredBy !== 'system') return null;
  return {
    // Causa non registrata: si dice il fatto certo — l'ha portata il sistema —
    // senza affermare che sotto non ci sia niente, che qui non lo sappiamo.
    label: tr(task.deliveredReason ? SYSTEM_DELIVERY_CHIP[task.deliveredReason] : 'board.systemDelivery.chip.unknown'),
    title: systemDeliveryNote(task.deliveredReason, tr),
  };
}

/**
 * DUE CHIP PER LO STESSO FATTO SONO UNO SOLO, e questa e' la regola che sceglie.
 *
 * `systemDeliveryChip` esiste dal 29/07 e dice «non l'ha consegnato l'agent».
 * `reviewEvidence(...).kind === 'empty'` e' arrivato il 17/08 e dice «l'agent
 * non ha prodotto niente». Il secondo insieme e' contenuto nel primo per
 * costruzione — `empty` pretende `delivered_by = 'system'` in review, che e'
 * esattamente la condizione del primo — quindi ogni card `empty` ne portava
 * DUE, stesso ambra e stessa icona: sulla card `5cf58e29` si leggeva «non
 * consegnato» e «Niente consegnato» a 268px di larghezza, uno accanto all'altro.
 *
 * Chi vince. Quando la ragione di sistema e' `null` o `retries_exhausted` le
 * due chip dicono le STESSE parole, e vince «niente consegnato» perche' il suo
 * tooltip e' quello utile: dice che non c'e' un diff da guardare e cosa fare
 * invece. Le altre tre ragioni (`model_refused`, `fanout`, `parked_children`)
 * aggiungono un fatto che l'altra non ha, e allora vince la ragione.
 *
 * Nessun test lo prendeva: `card-meta-row-completeness` verifica che una chip
 * si MONTI, non che due non dicano la stessa cosa.
 */
export function nothingDeliveredWins(reason: BoardTask['deliveredReason']): boolean {
  return reason === null || reason === undefined || reason === 'retries_exhausted';
}

/**
 * La card è in review SENZA che nessuno abbia consegnato niente.
 *
 * Misurato il 13/08 su due card vere: 5472e584 aveva consegnato, c0849d9d era
 * finita lì col turno esaurito, e sulla board erano indistinguibili. Le SCELTE
 * erano le stesse («Landa su main» verde sulla card, «Approva» verde nel
 * drawer), quindi la differenza si scopriva solo aprendo un diff vuoto.
 *
 * Due delle quattro ragioni di sistema restano fuori, e non per prudenza: hanno
 * già una superficie loro, e la scelta giusta lì non è nessuna di queste.
 * `fanout` si decide dal pannello Tentativi (quale tentativo tenere), e
 * `parked_children` è una domanda con le sue due risposte rapide. Riscrivere
 * anche i loro bottoni sarebbe una decisione diversa da questa.
 */
export function isUnfinishedReview(
  task: Pick<BoardTask, 'status' | 'deliveredBy' | 'deliveredReason'>,
): boolean {
  if (task.status !== 'review' || task.deliveredBy !== 'system') return false;
  return task.deliveredReason === null
    || task.deliveredReason === 'retries_exhausted'
    || task.deliveredReason === 'model_refused';
}

/*
 * ─────────────────────────────────────────────────────────────────────────────
 * I DUE VERSI DELL'ATTESA, e perché non possono condividere una parola.
 *
 * Fino al 12/08 la stessa card poteva portare «in attesa di: X» e «3 in
 * attesa», che sono fatti OPPOSTI: il primo è «io aspetto un altro», il
 * secondo è «altri tre aspettano me» — e chiudere questa card, nel secondo
 * caso, ne sblocca tre. L'unico indizio era il numero davanti, e la
 * disambiguazione stava nel `title`: cioè in un tooltip, che vede solo chi ha
 * un mouse e sa di doverlo cercare. Su un telefono non esisteva proprio.
 *
 * Quindi i due verbi ora si scrivono qui, uno accanto all'altro, e non
 * condividono nemmeno una parola: **«aspetta …»** = io aspetto. **«… la
 * aspettano»** = altri aspettano me. Il test in `board.test.ts` pinna che
 * restino disgiunti — è l'unica cosa che impedisce alla parola di tornare.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/**
 * IO ASPETTO un altro task: cosa scriverci, o `null` se non va disegnato.
 *
 * Decide dal LINK (`blockedByTaskId`), non da chi c'è nella lista che il client
 * ha in mano. La card lo derivava cercando il bloccante fra i task fetchati —
 * un progetto, `rootsOnly`, non archiviati — quindi un bloccante fuori da quel
 * taglio faceva sparire il chip e la card sembrava libera di partire mentre il
 * dispatcher la teneva ferma. Il titolo lo risolve il server (`blockedBy`);
 * quando manca il chip resta, degradato: «c'è un legame» è l'informazione che
 * conta, il titolo è il di più.
 *
 * Muto solo quando il bloccante è chiuso o archiviato — lo stesso predicato del
 * gate di dispatch lato server: lì il task riparte, qui il chip si spegne.
 */
export function blockedByChip(
  task: Pick<BoardTask, 'blockedByTaskId' | 'blockedBy'>,
  tr: Translate,
): { label: string; title: string } | null {
  if (!task.blockedByTaskId) return null;
  const b = task.blockedBy;
  if (b && (b.status === 'done' || b.archived)) return null;
  return b
    ? {
      label: tr('board.blocked.on', { what: b.text }),
      title: tr('board.blocked.onTitle', { what: b.text }),
    }
    : {
      label: tr('board.blocked.unknown'),
      title: tr('board.blocked.unknownTitle'),
    };
}

/**
 * ALTRI ASPETTANO ME: quanti, e cosa succede quando chiudo. `null` = nessuno.
 *
 * Il verbo è coniugato apposta al plurale con la card come oggetto — «3 la
 * aspettano» — perché è la forma che NON si può leggere al contrario. «3 in
 * attesa», che c'era prima, si legge benissimo come «questa card sta
 * aspettando tre cose», ed è il rovescio esatto della verità: qui la card è
 * quella che sblocca, non quella bloccata.
 */
export function waitingOnThisChip(
  task: Pick<BoardTask, 'waitingOnCount' | 'status'>,
  tr: Translate,
): { label: string; title: string } | null {
  const n = task.waitingOnCount;
  if (n <= 0 || task.status === 'done') return null;
  return n === 1
    ? { label: tr('board.waitingOnThis.one'), title: tr('board.waitingOnThis.oneTitle') }
    : { label: tr('board.waitingOnThis.many', { n }), title: tr('board.waitingOnThis.manyTitle', { n }) };
}

/**
 * Il chip «chi la lavora» di un sottotask senza agente proprio: cosa scriverci,
 * o `null` se non va disegnato.
 *
 * Due chip e non uno, perché le due risposte servono a due persone diverse.
 * `parent-turn` rassicura chi guarda la board — la card è in mano a qualcuno,
 * dentro il turno di un antenato, ed è il flusso voluto. `unattended` è invece
 * l'unico caso che chiede un intervento: nessuno la sta lavorando, e finora non
 * lo diceva nessuno (il recupero orfani filtra sul chip di dispatch, che in
 * questa forma non c'è). Tacere sul primo per non urlare il secondo lascerebbe
 * la card ambigua com'era: è proprio la coppia che la disambigua.
 *
 * Il titolo dell'antenato lo risolve il server (`subtaskWork.ancestor`): la
 * lista della board è un progetto solo, `rootsOnly`, non archiviati, e il padre
 * di un sottotask quasi mai ci sta dentro.
 */
export function subtaskWorkChip(
  task: Pick<BoardTask, 'subtaskWork'>,
  tr: Translate,
): { kind: SubtaskWork['kind']; label: string; title: string } | null {
  const w = task.subtaskWork;
  if (!w) return null;
  if (w.kind === 'unattended') {
    return {
      kind: 'unattended',
      label: tr('board.subtaskWork.unattended'),
      title: tr('board.subtaskWork.unattendedTitle'),
    };
  }
  return {
    kind: 'parent-turn',
    label: tr('board.subtaskWork.parentTurn'),
    title: tr('board.subtaskWork.parentTurnTitle', { what: w.ancestor.text }),
  };
}

/**
 * La ragione di coda da disegnare sulla riga di uno step, o `null` se la riga
 * non deve dire niente.
 *
 * Uno step non compare MAI in una colonna della board (le colonne sono
 * `rootsOnly` e recuperano i soli step orfani): l'albero dei sottotask del
 * padre è l'unico posto dove quella riga sta già sotto gli occhi. Il dato
 * viaggia già nel payload di ogni figlio — mancava solo chi lo disegnasse.
 *
 * Filtro su `stalled` e non su «c'è una ragione»: `queued` e `waiting` sono la
 * vita normale di uno step (in coda, oppure in mano al padre) e riempirebbero la
 * checklist di chip che non chiedono niente a nessuno. La visibilità comprata
 * col rumore non è visibilità: la riga davvero ferma sparirebbe tra le altre.
 */
export function subtaskQueueChip(
  task: Pick<BoardTask, 'queueReason'>,
): QueueReason | null {
  const reason = task.queueReason;
  if (!reason || reason.tone !== 'stalled') return null;
  return reason;
}

/**
 * Se la riga di uno step si apre nel drawer.
 *
 * Una riga nuda (niente descrizione, niente figli, nessun tab d'agente) non ha
 * niente da mostrare: resta uno `span`, così non finge un click che non porta
 * da nessuna parte. Ma una riga FERMA ha qualcosa da dire — il motivo per
 * esteso, che nel chip sta troncato — e allora deve potersi aprire.
 */
export function subtaskOpenable(
  task: Pick<BoardTask, 'description' | 'assignedTopicId' | 'subtaskCount' | 'queueReason'>,
): boolean {
  return !!task.description || task.subtaskCount > 0 || !!task.assignedTopicId || !!subtaskQueueChip(task);
}

/**
 * Deadline chip: a `dueDate` (ISO date or datetime) as a short label, flagged
 * `overdue` once it is in the past and the card is not closed. `null` = no date.
 * A bare date (no time) stays due through the end of that day.
 */
export function dueDateChip(
  task: Pick<BoardTask, 'dueDate' | 'status'>,
  tr: Translate,
  now: number = Date.now(),
  locale?: string,
): { label: string; title: string; overdue: boolean } | null {
  if (!task.dueDate) return null;
  const when = new Date(task.dueDate);
  if (Number.isNaN(when.getTime())) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(task.dueDate);
  const end = dateOnly ? when.getTime() + 24 * 3600 * 1000 : when.getTime();
  const overdue = task.status !== 'done' && now >= end;
  const text = dateOnly
    ? when.toLocaleDateString(locale, { timeZone: 'UTC', day: 'numeric', month: 'short' })
    : when.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  return {
    label: tr(overdue ? 'board.card.dueOverdue' : 'board.card.due', { date: text }),
    title: tr(overdue ? 'board.card.dueOverdueTitle' : 'board.card.dueTitle', { date: text }),
    overdue,
  };
}

/**
 * Scheduled chip: the run outside Topics that works this card, as «who · when»
 * in the viewer's time zone (e.g. «Jarvis · gio 12/11 10:00»). `null` = no scheduled run.
 * The card is planned work, not queued work: the dispatcher leaves it alone.
 */
export function scheduledChip(
  task: Pick<BoardTask, 'scheduled'>,
  tr: Translate,
  locale?: string,
): { label: string; title: string } | null {
  const s = task.scheduled;
  if (!s?.by) return null;
  const when = s.at ? new Date(s.at) : null;
  const at = when && !Number.isNaN(when.getTime())
    ? new Intl.DateTimeFormat(locale, { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .format(when).replace(',', '')
    : null;
  const label = at ? `${s.by} · ${at}` : s.by;
  return { label, title: tr('board.card.scheduledTitle', { label }) };
}

/**
 * «Rimanda a»: on a `backlog` card with a `wakeAt`, shows when it comes back
 * to `todo` on its own (e.g. «back Thu 26/11 09:00»). `null` elsewhere.
 */
export function wakeChip(
  task: Pick<BoardTask, 'wakeAt' | 'status'>,
  tr: Translate,
  locale?: string,
): { label: string; title: string } | null {
  if (task.status !== 'backlog' || !task.wakeAt) return null;
  const when = new Date(task.wakeAt);
  if (Number.isNaN(when.getTime())) return null;
  const at = new Intl.DateTimeFormat(locale, { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(when).replace(',', '');
  return { label: tr('board.card.wakeAt', { date: at }), title: tr('board.card.wakeAtTitle', { date: at }) };
}

/**
 * Il chip «riaperta»: una card che ERA consegnata e non lo è più lo dice sulla
 * card, dove si guarda — non solo nel thread.
 *
 * Misurato l'11/08: undici card uscite da `done` in sei ore. Non se n'era persa
 * nessuna, ma dalla colonna si vedeva solo un buco al posto di una cosa fatta, e
 * il motivo (che c'era sempre) viveva nel commento. `null` = la card non è mai
 * uscita dalla consegna, o ci è tornata (allora il ciclo è chiuso e il segno
 * cade).
 *
 * Il tooltip non nomina più la colonna di partenza: adesso il segno si accende
 * anche uscendo da `review`, e «Era in Done» sarebbe stato falso su tre uscite
 * su quattro.
 */
export function reopenedChip(
  task: Pick<BoardTask, 'reopenedAt' | 'reopenedBy' | 'reopenedActor'>,
  tr: Translate,
  locale?: string,
): { label: string; title: string; detail: string } | null {
  if (!task.reopenedAt) return null;
  const when = new Date(task.reopenedAt);
  // The date follows the reader, not the machine that wrote it: pinning it to
  // one locale was the same defect as pinning the sentence around it.
  const quando = Number.isNaN(when.getTime()) ? task.reopenedAt : when.toLocaleString(locale);
  const chi = task.reopenedActor === 'human'
    ? tr('board.reopened.byYou')
    : task.reopenedActor === 'system'
      ? tr('board.reopened.bySystem')
      : tr(task.reopenedBy ? 'board.reopened.byNamedAgent' : 'board.reopened.byAgent', { who: task.reopenedBy ?? '' });
  // `detail` è la stessa frase senza preamboli: la banda del drawer ha già la
  // parola «Riaperta» in grassetto e ripeterla la renderebbe illeggibile.
  const detail = tr('board.reopened.detail', { who: chi, when: quando });
  return {
    label: tr('board.reopened.label'),
    detail,
    title: tr('board.reopened.title', { detail }),
  };
}


/**
 * La priorità «auto» è una promessa SULLA CODA, e come tutte le promesse ha una
 * scadenza.
 *
 * `priorityAuto` vuol dire: nessuno ha scelto, la sceglierà l'agent appena
 * inquadra il lavoro. Ha senso finché il task è ancora in coda — è lì che la
 * priorità serve, perché è l'ordine con cui i task partono. Appena il task È
 * partito, la coda l'ha già servito: la priorità non ordina più niente, e quella
 * valutazione, se non è arrivata, non arriverà.
 *
 * Continuare a scrivere «Priorità auto» sulla scheda di un task in lavorazione
 * promette all'umano una cosa che non succederà, e nasconde il valore
 * effettivamente in vigore (il default, Media, se nessuno ha toccato niente).
 * Dopo la coda si mostra il valore vero.
 */
export function priorityAwaitingAgent(task: { status: TaskStatus; priorityAuto: boolean }): boolean {
  return task.priorityAuto && (task.status === 'backlog' || task.status === 'todo');
}


/** A card before or after this one in its dependency chain. */
export interface ChainCard {
  id: string;
  text: string;
  status: TaskStatus;
  archived: boolean;
  /** It no longer holds anybody back. */
  done: boolean;
}

/** What a still card waits for. `work` only describes the bottom of a chain. */
export interface CardWait {
  kind: 'cards' | 'proposal' | 'time' | 'person' | 'work';
  why?: string;
  until?: string;
  detail?: string;
  cards?: { id: string; text: string }[];
  /** The card at the bottom of the chain, with what it waits for itself. */
  holding?: CardWait & { id: string; text: string };
}

export interface BoardTask extends CardWorkFields, CardAsks {
  /** Every card this one comes after. */
  blockers?: ChainCard[];
  /** The cards that come after this one. */
  blocking?: ChainCard[];
  waitsOn?: CardWait;
  id: string;
  projectId: string;
  text: string;
  /**
   * SOLO dal dettaglio (`boardApi.get`). La lista non la porta: erano 470 KB
   * sui 1,4 MB del feed per un testo che la card taglia comunque a due righe.
   * Chi disegna una card legge `descriptionPreview`.
   */
  description: string | null;
  /**
   * I primi 240 caratteri della descrizione — ciò che la card disegna.
   *
   * Opzionale perché un server più vecchio del client non lo manda (il guscio
   * Tauri incorpora il suo `public/` e può restare indietro rispetto al server
   * su :3333): chi lo legge ricade su `description`.
   */
  descriptionPreview?: string | null;
  /**
   * Gli ultimi commenti PARLATI del thread, dal più vecchio al più recente:
   * quello che la card in review mostra (l'ultima parola dell'agente e la
   * richiesta umana a cui risponde). Il server li attacca SOLO alle schede in
   * review, che sono le uniche a disegnarli.
   *
   * `undefined` = questo server non li manda (client più nuovo del server) e la
   * card torna a chiedere il dettaglio; `[]` = non c'è niente da mostrare, e
   * nessuna richiesta parte.
   */
  recentComments?: CardComment[];
  status: TaskStatus;
  priority: number;
  /** Nobody chose a priority: the dispatched agent evaluates and sets one. */
  priorityAuto: boolean;
  kanbanOrder: number;
  assignedTo: string | null;
  /**
   * The person + device behind the most recent collaborator write on this
   * task — separate from `assignedTo` (free text) and from a dispatched
   * agent's `machineId` (a fleet node). See `server/services/task-shapes.ts`.
   * `null`/absent = no collaborator has written on this task yet.
   */
  lastActorPersonName?: string | null;
  lastActorDeviceName?: string | null;
  /** Person who requested the most recent delegated agent run. This is not the
   * assignee, last author or executing agent. */
  runInitiatorPersonName?: string | null;
  /** Device identity used when a delegated run was granted directly to a device. */
  runInitiatorDeviceName?: string | null;
  /** Computer selected by the owner-issued start capability for that run. */
  runComputerName?: string | null;
  /** ON THE WIRE: it arrives only when it has a value (absent = never happened). */
  dueDate?: string;
  /** The scheduled run outside Topics that works this card (who, when). Absent = none. */
  scheduled?: { by: string; at: string | null };
  /** «Rimanda a»: the card wakes itself back to `todo` at this instant. ON THE WIRE only while pending. */
  wakeAt?: string;
  createdAt: string;
  /** ON THE WIRE: it arrives only when it has a value (absent = never happened). */
  completedAt?: string;
  updatedAt: string;
  /** Topic (chat tab) the dispatched agent works this task in, if any. */
  assignedTopicId: string | null;
  /** The card's own chat, kept across requeues and after done (KANBAN-150). Absent on an older server. */
  topicId?: string | null;
  /** Soft-deleted: off the board, kept for history. A drawer already open on
   *  it still gets a GET — this is how it finds out, since the status
   *  `archive()` leaves untouched (still e.g. `review`) would read as live. */
  archived: boolean;
  /** null = not dispatched; queued | starting | working | needs_input. */
  dispatchState: string | null;
  /** Why the last dispatch attempt was released/parked (visible feedback). */
  dispatchError: string | null;
  dispatchQueue?: import('../../../shared/board').DispatchMemoryQueueCard | null;
  /** Parent task when this is a nested subtask (unlimited depth). */
  parentTaskId: string | null;
  /** Reviewable output (http/https URL) shown in the task's review panel.
   *  ON THE WIRE: it arrives only when it has a value. */
  outputUrl?: string;
  /**
   * Esito della sonda server-side sull'output_url.
   * `'live'` = risponde, `'dead'` = morto, `'unknown'` = mai provata.
   * `null` = nessun output_url, campo non rilevante.
   * Il client mostra il link solo su `live`; su `dead` mostra un avviso;
   * su `unknown` (incluso `null`) tace.
   */
  urlProbeStatus: 'live' | 'dead' | 'unknown' | null;
  urlProbeCheckedAt?: string;
  /** Screenshot della consegna (path assoluto allowlistato) — thumbnail
   *  sulla card, servito via /api/media. */
  /** A che punto e' la corsa dei controlli, mentre `checksState` e' `running`.
   *  Assente da un server piu' vecchio: la card torna a dire «check in corso». */
  checksProgress?: { done: number; total: number; steps?: CheckStep[] } | null;
  /** The pull request and the run a `github-ci:` row is waiting on, while it
   *  waits. Absent from an older server: the card stays without links. */
  checksCi?: { prUrl: string; runUrl?: string } | null;
  previewImage: string | null;
  /** LE ALTRE evidenze allegate nel thread, per il carosello della card.
   *  Vuoto (o assente, da un server piu' vecchio) = una slide sola. */
  previewImages?: string[];
  /** L'anteprima è stata RITIRATA perché non era evidenza (duplicata, un
   *  placeholder, un errore). Stato della card, non messaggio nel thread: si
   *  spegne da solo appena ne arriva una nuova. `null` = mai successo. */
  previewRetiredAt: string | null;
  previewRetiredReason: string | null;
  /** Paths the retirement rejected: the server already drops them from `previewImages`. */
  previewRejected?: string[];
  /** Dispatch contract: agent delivers a PLAN to review before implementing. */
  planFirst: boolean;
  /** IL commento che È il piano — scritto dal server quando il piano arriva
   *  (contratto piano-prima). `null` sui task nati prima del puntatore: la tab
   *  "Piano" ha una ricaduta esplicita per quelli. */
  planCommentId?: string;
  /** When the current claim started — anchors the live "ci sta mettendo" ticker. */
  inProgressAt?: string;
  /** When a server shutdown cut this card's turn in half. Absent = it never
   *  happened, which is the normal case. Read by the terminal pane of the
   *  session that died with it (`Terminal/dormantCause.ts`). */
  interruptedAt?: string;
  /** Cumulative agent effort across every turn (dispatcher-recorded).
   *  agentTokens = input+output+cacheWrite (dedup by API message id); cache
   *  READS ride separately — the context re-read pressure, not "work" tokens. */
  agentMs: number;
  /** Times an agent was sent on it since it last got somewhere: from the second, the card says so. */
  dispatchAttempts?: number;
  agentTokens: number;
  agentCacheReadTokens: number;
  /** The agent's spend on this card, in USD cents. Priced by the server (the
   *  price list lives there): multiplying tokens by a rate in here would give a
   *  number different from the server's, i.e. two truths. */
  agentCostCents: number;
  /** Direct-children counters (board badges: "↳ done/total"). */
  subtaskCount: number;
  subtaskDoneCount: number;
  /** Steps at any depth in review waiting on a person; absent when none. */
  subtaskReviewCount?: number;
  /** Human interactions in the thread: 'user' comments (kind='comment') — the
   *  AI/agent, system notes and status events are excluded. Shown on the card. */
  userCommentCount: number;
  /** Model the dispatched agent runs on; null = provider default ("Auto"). */
  model: string | null;
  /** AICTRL-01 routing switch; null = never set explicitly (legacy topics: fallback). */
  topicsRouting?: boolean | null;
  /**
   * The paired node this card runs on. `null` = this machine (KANBAN-76). The
   * choice is human, except the overflow: a card held by this Mac's memory
   * floor for two minutes moves by itself, and then `overflowedAt` says so.
   */
  machineId: string | null;
  /** "This Mac only": the overflow never moves it (absent on an older server). */
  stayLocal?: boolean;
  /** When the overflow moved it off this machine because the Mac was full. */
  overflowedAt?: string;
  /**
   * Per-card override of the board's auto-merge switch: `'board'` (follow the
   * board's own switch, the default), `'yes'` (land on its own even with the
   * switch off), `'no'` (stay in review even with the switch on). Absent on an
   * older server reads the same as `'board'`.
   */
  autoMergeIntent?: 'board' | 'yes' | 'no' | 'ai_ask';
  /** Who does each step (`shared/step-owners.ts`); absent = the defaults. */
  ownership?: CardOwnership;
  /** Who opened the card: `human`, `agent:<name>`, `cron:<name>` (`shared/created-by.ts`); absent/null = born before the field. */
  createdBy?: string | null;
  /** Channel or session the card was opened from; absent on old cards. */
  createdSource?: string;
  /** The executable acceptance bar. */
  bar?: string;
  /** What an agent's card still lacks to finish by itself (`shared/agent-card-contract.ts`); absent = complete or not subject. */
  createdMissing?: string[];
  /** The chat the card came from, only while it exists. */
  openerTopicId?: string;
  /** That chat's name. */
  openerName?: string;
  /** The always-on agent that chat belongs to (`shared/agent-home.ts`), when it is an agent's chat. */
  openerAgent?: string;
  /** The Jarvis channel the work came from (Discord, WhatsApp, Telegram), only while its chat exists; `agent` answers in it. */
  channel?: { topicId: string; name: string; kind: ChannelKind; place?: ChannelPlace; agent?: string };
  /** The workflow column when it is not the default one of the status (`shared/workflow.ts`); absent/null = the default column. */
  stage?: string | null;
  /** The question for the person the delivery carried. */
  humanAsk?: string;
  /** The answers offered beside `humanAsk`: a card draws them as buttons. */
  humanAskOptions?: string[];
  /** The question in one sentence, what a yes does, what kind of thing it is and what it goes with. */
  humanAskShort?: string;
  humanAskYes?: string;
  humanAskKind?: AskKind;
  humanAskTopic?: string;
  humanAskBy?: string;
  /** Who asked `humanAsk` (`humanAskBy` is who said its fields): an agent, or null for an automatic notice. */
  humanAskAuthor?: 'agent' | null;
  /** Its question cannot be read in a list: until when the card is put aside for it (ISO). */
  unclearUntil?: string;
  /** The class it was asked under (`shared/ask-class.ts`); `system` is the board's own. */
  humanAskClass?: string | null;
  /** Set on this device, never by the server: answered here, the server has not said so yet (`setAnsweredCards`). */
  answeredHere?: boolean;
  /** Who decided the work goes to main ('human' | 'auto'): the card is in, or will return to, the CI phase. */
  landIntent?: "human" | "auto";
  landIntentCommit?: string;
  /** Lo sforzo con cui il task ha girato davvero (dal topic dell'agente). Con la
   *  board su `auto` lo sceglie il classificatore, e questo è l'unico posto in
   *  cui la scelta si legge: è la leva di costo più pesante che abbiamo. */
  effort?: string | null;
  /** Root task this one is gated on — the dispatcher won't start it until that task is done. */
  blockedByTaskId: string | null;
  /** The pull request this card waits to see merged. */
  blockedByPr?: number | null;
  /** Lo stesso bloccante risolto dal server (titolo + stato + archiviato). È la
   *  fonte del chip «in attesa di»: la lista fetchata non lo contiene sempre.
   *  null = nessun link, o la riga puntata non esiste più. */
  blockedBy: BlockerRef | null;
  /** Chi lavora questo sottotask quando non ha un agente suo — derivato dalla
   *  catena dei padri dal server. `null` = la domanda non si pone. */
  subtaskWork: SubtaskWork | null;
  /** L'altra metà del legame, contata dal server: quanti task VIVI (non
   *  archiviati, non done) aspettano questo. È la fonte del chip «N in attesa»:
   *  contandoli nella lista fetchata sparivano i dipendenti che sono sottotask
   *  o stanno in un altro progetto. */
  waitingOnCount: number;
  /**
   * The last word in the thread is an unanswered question.
   *
   * The durable twin of the `task:awaiting-human` event, which is edge-triggered
   * and dies with the process: after a server restart, or for a window opened
   * later, this is the only way the card knows it is parked on you. KANBAN-71.
   */
  awaitingAnswer?: boolean;
  /**
   * Does the card wait for a person, and why: the server's ONE rule
   * (`waitOnPerson`, shared/waits-on-person.ts) over the whole text. Absent =
   * it waits for no one. Read it, never recompute it from `descriptionPreview`.
   */
  waitOnPerson?: { reason: 'question' | 'human_ask' | 'waits' | 'review' | 'parked'; detail?: string };
  /**
   * Where a card IN REVIEW stands, decided by the server: a person's turn (`reason`) or going on by itself (`at`),
   * as i18n keys. Read it through `lib/reviewPlace.ts`; absent in any other column.
   */
  reviewPlace?: CardReviewPlace;
  /**
   * PERCHÉ questa card è ferma in `todo`, in una frase GIÀ SCRITTA dal server.
   * `null` fuori da `todo`, o con un agente già in volo.
   *
   * Qui non c'è niente da derivare, ed è apposta: la decisione di non
   * dispacciare la prende il dispatcher, e due dei suoi ingredienti non stanno
   * nemmeno sulla card (l'interruttore di dispatch, e la posizione in una coda
   * che è machine-wide mentre questa lista è un progetto solo). Dedurla qui
   * vorrebbe dire dire la regola di ieri con la faccia sicura, il giorno che il
   * dispatcher cambia — lo stesso conto già pagato con `waitingOnCount`.
   */
  queueReason: QueueReason | null;
  /** When blocked, hand the new agent the blocker's session context instead of a cold start. */
  reuseBlockerContext: boolean;
  /** Branch the task delivered on, snapshot at review-time (diagnostics). */
  deliveryBranch: string | null;
  /** Tip of that branch at review-time — the durable handle the audit checks. */
  deliveryCommit: string | null;
  /** Da quando la card aspetta una risposta umana. `null` = mai passata di qui
   *  dopo la migration: non si inventa un istante che nessuno ha registrato. */
  reviewAt: string | null;
  /** QUANTO lavoro c'è dentro la consegna. `null` = non misurato (git muto o
   *  card senza worktree), che è diverso da zero: zero direbbe «misurato, non
   *  ha prodotto niente». Serve alla colonna review, che chiedeva «Approva»
   *  senza dire cosa si stesse approvando. */
  deliveryFilesChanged: number | null;
  deliveryInsertions: number | null;
  deliveryDeletions: number | null;
  /** How many files changed in the worktree WITHOUT reaching a commit, counted
   *  at delivery. `null` = never measured. The three numbers above count
   *  commits, so a turn that ended before committing leaves them at zero and
   *  the card reads as "produced nothing": this one says how much work is
   *  waiting there anyway. */
  deliveryUncommittedFiles: number | null;
  /** Landing audit verdict: is the delivered work actually on main?
   *  null = never audited (no delivery recorded). 'unlanded' is the alarm. */
  landingState: "landed" | "unlanded" | "unverifiable" | "superseded" | "unpushed" | null;
  landingCheckedAt?: string;
  /** Deploy proposed at approve (board setting `deployCommand`). `null` = never
   *  proposed. `'proposed'` shows the "Deploya ora" banner; the outcome
   *  (`deployed`/`failed`) is told in the thread as a system comment. */
  deployState: "proposed" | "running" | "deployed" | "failed" | null;
  /** Esito dei checks pre-review. null = mai girati — NON un verde. */
  /**
   * `unknown` = i comandi non sono arrivati in fondo (quasi sempre il tetto dei
   * 20 minuti su una macchina carica). NON e' una sfumatura di `fail`: rosso
   * dice «il codice e' rotto, non approvare», non-misurato dice «non lo
   * sappiamo». Misurate il 18/08: 6 card su 15 marcate rosse erano solo scadute.
   */
  checksState: "running" | "pass" | "fail" | "unknown" | null;
  checksAt: string | null;
  /** Commit su cui sono girati: se il branch è avanzato, il verde è scaduto. */
  checksCommit: string | null;
  checks: CheckRun[] | null;
  /** Chi l'ha portato in review. 'system' = non è una consegna: è un turno finito
   *  male che qualcuno deve guardare, e sotto può non esserci un deliverable. */
  deliveredBy: 'agent' | 'human' | 'system' | null;
  /** Perché, quando `deliveredBy === 'system'`. La prosa sta nel thread. */
  deliveredReason: 'retries_exhausted' | 'model_refused' | 'fanout' | 'parked_children' | 'pr_closed' | null;
  /** Chi ha chiuso la card l'ultima volta: 'human' = una decisione di Attilio
   *  (approvazione o trascinamento) e un agent non la riapre. */
  doneActor: 'human' | 'agent' | 'system' | null;
  /** La card è USCITA da done: quando, per mano di chi, con che ruolo. Resta
   *  finché non torna done. È il chip «riaperta»: senza, la colonna mostrava
   *  solo un buco dove c'era una cosa fatta. */
  reopenedAt: string | null;
  reopenedBy: string | null;
  reopenedActor: 'human' | 'agent' | 'system' | null;
  /** Le etichette (migration 100), con chi le ha scritte. `visibile`/`invisibile`
   *  decidono chi chiude la card e le DERIVA il server dal diff alla consegna;
   *  il resto filtra. Vocabolario e regola: `shared/task-labels.ts`. */
  labels: TaskLabelRow[];
}

export interface TaskWithThread {
  task: BoardTask;
  comments: TaskComment[];
  /** Direct subtasks (drawer list). */
  children: BoardTask[];
}

/**
 * Derive the board `projectId` from an absolute project path.
 *
 * Stessa dichiarazione del server, non una gemella: `boardIdForPath` è il nome
 * con cui il client la conosce (`TopicTree`, `KanbanBoardPane`), ma la funzione
 * è quella di `shared/board.ts`. Il test di parità qui accanto resta: adesso
 * misura che l'alias punti ancora al vettore giusto, non che due copie siano
 * ancora d'accordo.
 */
export { projectIdForPath as boardIdForPath } from '../../../shared/board';

/**
 * `read` routes a GET through the app-wide coalescer: a read the boot asks
 * from several places (the global feed: useGlobalBoard's mount read and its
 * WebSocket-open re-read, 84 KB each) becomes one request within the window.
 */
export async function req<T>(path: string, init?: GestureInit, read?: { ttlMs: number }): Promise<T> {
  const fullInit = interfaceInit(init);
  const resp = read
    ? await coalescedFetch(`/api${path}`, fullInit, read)
    : await apiFetch(`/api${path}`, fullInit);
  return parseOrThrow<T>(resp);
}

function interfaceInit(init?: GestureInit): GestureInit {
  return {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      // The server accepts only this exact UI marker. Missing means a direct
      // local API caller; privileged origins are assigned server-side.
      'X-Topics-Action-Origin': 'interface',
      ...(init?.headers || {}),
    },
  };
}

async function parseOrThrow<T>(resp: Response): Promise<T> {
  const text = await resp.text().catch(() => '');
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  // The server's `code` rides on the error: the caller can say why in the
  // reader's language instead of the server's English text.
  if (!resp.ok) throw Object.assign(new Error((parsed as { error?: string } | undefined)?.error || text || resp.statusText), { code: (parsed as { code?: string } | undefined)?.code, status: resp.status });
  return parsed as T;
}

/**
 * The global feed, page by page, each page held with its ETag (`readBoardPages`).
 *
 * The boot's reads come through here too, so the first one seeds the ETags and
 * the first re-read after a boot is already a 304. They never SEND them: `read`
 * puts them on the app-wide coalescer, which shares one request among callers by
 * method and URL (reproduced by the review of 14/10).
 */
async function readFeed(read?: { ttlMs: number }): Promise<BoardTask[]> {
  return (await readBoardPages('/api/all-boards/tasks', 0, read)).tasks;
}

/** @internal Tests only: forget the held pages. */
export function __resetFeedRevalidation(): void {
  heldPages.clear();
  joined.clear();
}

export interface CreateTaskBody {
  text: string;
  /** The workflow column to be born in; absent = the default column of its status. */
  stage?: string;
  description?: string | null;
  priority?: number;
  assignee?: string | null;
  status?: TaskStatus;
  /** Nest under this task (subtask, unlimited depth). */
  parentTaskId?: string | null;
  /**
   * Files attached to the task AT BIRTH (absolute paths from /api/upload). The
   * server writes them as the thread's first message, before dispatching: the
   * screenshot the work was asked with is on the card from the start, not a
   * comment landing after the agent has already left.
   */
  media?: string[];
  /** Dispatch contract: the agent plans first, implements after human approval. */
  planFirst?: boolean;
  /** Model the dispatched agent runs on; omitted/null = provider default ("Auto"). */
  model?: string | null;
  /** AICTRL-01 routing switch; omitted/null = never set explicitly. */
  topicsRouting?: boolean | null;
  /** Gate: don't dispatch until this root task is done. */
  blockedByTaskId?: string | null;
  blockedByTaskIds?: string[];
  /** When blocked, hand the new agent the blocker's session context. */
  reuseBlockerContext?: boolean;
  /** "Mac only" at birth: the overflow dispatch never moves the card off this Mac. */
  stayLocal?: boolean;
  /**
   * Il link (parent o blocker) arriva da una proposta di intake ACCETTATA: il
   * server scrive il perché nei thread di entrambe le card. Senza questo flag
   * il link resta muto — che va bene per uno step aggiunto a mano dal drawer,
   * mai per un collegamento che qualcuno ha solo confermato con un click.
   */
  intakeLink?: boolean;
  /** Il motivo, in chiaro, così com'è stato mostrato prima del click. */
  intakeReason?: string;
}

/**
 * La proposta dell'intake: dove andrebbe il testo che stai scrivendo. È una
 * PROPOSTA — finché non la si accetta non esiste nessun collegamento, e il
 * default (non fare niente) resta "task nuovo".
 */
// Dichiarata in shared/: la calcola il server e la disegna il client, e due
// copie libere di divergere sono esattamente ciò che il cancello sui doppioni
// di tipo esiste per impedire.
export type { LinkProposal } from '../../../shared/board';
import type { LinkProposal } from '../../../shared/board';
import { hasCodeToLand } from '../../../shared/board';

export interface UpdateTaskBody {
  /** Move under this task; null = back to the root. Same board only. */
  parentTaskId?: string | null;
  status?: TaskStatus;
  priority?: number;
  assignee?: string | null;
  text?: string;
  description?: string | null;
  /** How one sees the card is done (its acceptance bar); null clears it. */
  bar?: string | null;
  kanbanOrder?: number;
  /** «Rimanda a»: a future ISO instant that returns the card from `backlog`
   *  to `todo` on its own. Sending any OTHER `status` without this clears it. */
  wakeAt?: string | null;
  /** http(s) URL of the reviewable output; empty string clears it. */
  outputUrl?: string;
  /** Screenshot della consegna per la card (path assoluto allowlistato);
   *  empty string clears it. */
  previewImage?: string;
  /** Model the dispatched agent runs on; null clears back to "Auto". */
  model?: string | null;
  /** AICTRL-01 routing switch; null clears back to "never set explicitly". */
  topicsRouting?: boolean | null;
  /** The paired node the card runs on; null (or an empty string) clears it back
   *  to this machine. An unknown id is refused with `unknown_machine`. */
  machineId?: string | null;
  /** "This Mac only": the overflow never moves the card when the Mac is full. */
  stayLocal?: boolean;
  /** Per-card override of the board's auto-merge switch; see `BoardTask.autoMergeIntent`. */
  autoMergeIntent?: 'board' | 'yes' | 'no' | 'ai_ask';
  /** Gate: don't dispatch until this root task is done; null clears it. */
  blockedByTaskId?: string | null;
  /** The whole list of blockers; wins over `blockedByTaskId`. */
  blockedByTaskIds?: string[];
  /** When blocked, hand the new agent the blocker's session context. */
  reuseBlockerContext?: boolean;
  /** Agent delivers a plan to approve before implementing. */
  planFirst?: boolean;
  /** The workflow column (`shared/workflow.ts`); the status follows it. null = the default column of the status. */
  stage?: string | null;
}


/** Machine-wide dispatch settings (server: reserved board_settings row '*'). */
export interface GlobalSettings {
  /** Auto-dispatch master switch — a Todo task starts an agent on any board. */
  autoDispatch: boolean;
  /** The ONE machine-wide concurrency cap is auto-sized from live capacity. */
  maxAgentsAuto: boolean;
  /** The fixed machine-wide cap used when `maxAgentsAuto` is off. */
  maxAgents: number;
  /**
   * Which question the brake asks (KANBAN-75): `count` (the cap above) or
   * `resources` (the budget below). Both are OPTIONAL on the wire: a server
   * that predates them answers without, and the client reads that as `count`
   * with the default budget instead of breaking.
   */
  maxAgentsMode?: DispatchCapMode;
  /** How much of this computer Topics may use, 0..1, in `resources` mode. */
  budgetShare?: number;
  /** Free memory a check command needs before the server spawns it, in whole
   *  GB; `0` = that brake is off. Optional on the wire for the same reason as
   *  the two above: a server without it must read as "keep the default", never
   *  as "switched off". */
  checksMemFloorGB?: number;
  /**
   * THE TWO SPEND CAPS in USD cents, and they are born at ZERO: zero means
   * unlimited, i.e. no brake, which is the state of a fresh install. The client
   * proposes no value for them: the cap line shows up only if a person wrote one.
   */
  agentCostCapCents: number;
  agentCostCapCents24h: number;
  /** The same 24h limit as value + unit, like a project limit. */
  agentCostLimit24h?: { value: number; unit: 'currency' };
  /** What the agents have SPENT: the rolling 24h window and the total. Always
   *  read, even with the caps off: they are the reason the counter exists. */
  agentSpendCents24h: number;
  agentSpendCentsTotal: number;
  /** The share of consumption that could NOT be priced (model with no price
   *  list), in equivalent tokens. Shown next to the number, or the total would
   *  pretend to be complete. */
  agentUnpricedCostTokens24h: number;
  agentUnpricedCostTokensTotal: number;
  /** How the engines that run cards are paid for; absent from an older server. */
  agentPayment?: MachinePayment;
  /** The default engine of a board with none of its own ('auto' = not set). */
  dispatchModel?: string;
  /** The default fallback order of a board with none of its own; `null` = built-in. */
  dispatchFallbackOrder?: string[] | null;
}

/** The two global defaults as the client holds and writes them. */
export interface DispatchDefaults {
  dispatchModel: string;
  dispatchFallbackOrder: string[] | null;
}

/** One commit that a publish (push) would ship. */
export interface PublishCommit {
  hash: string;
  subject: string;
  author: string;
  when: string;
}

/** Per-file summary line of a unified diff: the shared contract (`shared/change-set.ts`). */
export type DiffFileStat = ChangeSetFile;

/**
 * Perché NON c'è un diff — tre risposte, e tenerle separate è il punto: prima
 * erano lo stesso silenzio (il pannello non si disegnava affatto), e «la card non
 * ha prodotto codice» era indistinguibile da «non ho potuto guardare».
 *
 *  · `no_changes`     — la gamma esiste ed è venuta fuori vuota. Verificato.
 *  · `unreadable`     — nessuna gamma ricostruibile: il worktree è potato e non
 *                       c'è un riferimento durevole (o la card ha lavorato in
 *                       loco, senza un ramo suo da leggere).
 *  · `not_dispatched` — nessun agente ci ha mai lavorato: non c'è una domanda.
 */
export type DiffMissCode = 'no_changes' | 'unreadable' | 'not_dispatched';

/** Da dove viene la gamma — cambia cosa stai leggendo, quindi si dice. */
export type DiffSource = 'worktree' | 'landed-merge' | 'delivery-commit';

/**
 * What the diff panel draws: a changeset (`shared/change-set.ts`) whose
 * `revs` a card's test fixture may leave out.
 */
export type DiffPanelBundle = Omit<ChangeSet, 'revs'> & { revs?: DiffRevs | null };

/** A card's or a publish's changeset, with the fields only those routes add. */
export interface DiffBundle extends DiffPanelBundle {
  branch: string | null;
  range?: string;
  base?: string | null;
  code?: DiffMissCode;
  source?: DiffSource | null;
}

/** Which route a diff panel reads from: a card (or one attempt of its fan-out), a publish, or a chat's changeset. */
export type DiffPanelSource =
  | { kind: 'task'; projectId: string; taskId: string; attemptId?: string }
  | { kind: 'publish'; projectId: string }
  | { kind: 'topic'; topicId: string };

/** The route of a panel source, and the query it always carries (the attempt). */
function diffRoute(source: DiffPanelSource): { path: string; extra: string } {
  if (source.kind === 'topic') return { path: `/topics/${enc(source.topicId)}/changes/diff`, extra: '' };
  if (source.kind === 'publish') return { path: `/boards/${enc(source.projectId)}/publish-diff`, extra: '' };
  return {
    path: `/boards/${enc(source.projectId)}/tasks/${enc(source.taskId)}/diff`,
    extra: source.attemptId ? `&attempt=${enc(source.attemptId)}` : '',
  };
}

/**
 * The bytes of `path` at `rev` (a SHA of `revs`, or `worktree`), for a `fetch`.
 * `version` names which content of a `worktree` file is meant (`v=`, which the
 * route does not read): the name `worktree` stays while the agent rewrites the
 * file, and a page shows the picture it already holds for an unchanged URL.
 */
export function diffBlobPath(source: DiffPanelSource, path: string, rev: string, version?: string): string {
  const r = diffRoute(source);
  return `/api${r.path}?file=${enc(path)}&blob=${enc(rev)}${version ? `&v=${enc(version)}` : ''}${r.extra}`;
}

/**
 * The same bytes for an `<img src>`. Absolute: an `<img>` does not go through
 * the fetch shim, so under Tauri a relative URL would resolve against the
 * asset protocol and break.
 */
export function diffBlobUrl(source: DiffPanelSource, path: string, rev: string, version?: string): string {
  return `${serverHttpBase()}${diffBlobPath(source, path, rev, version)}`;
}

/**
 * Il totale in testa al pannello: quanti file, quante righe.
 *
 * Si conta sullo STAT, non sul patch: lo stat è completo per contratto (git lo
 * dà per numstat, che non ha tetto), il patch no — oltre il tetto del payload è
 * tagliato, e un totale contato lì direbbe «3 file» su una consegna da 40.
 * I binari escono come `-1`: contano come file toccato, non come righe.
 */
export function diffTotals(stat: DiffFileStat[]): { files: number; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const s of stat) {
    if (s.additions > 0) additions += s.additions;
    if (s.deletions > 0) deletions += s.deletions;
  }
  return { files: stat.length, additions, deletions };
}

/**
 * Ha senso chiedersi «cosa ha cambiato» per questa card?
 *
 * Sì appena qualcuno ci ha lavorato (o avrebbe dovuto): un agente assegnato, una
 * consegna registrata, o una card che sta in review/done — ed è quest'ultimo il
 * caso che conta, perché è lì che il silenzio faceva più danno. No su una card
 * di backlog che nessuno ha ancora toccato: quella la domanda non ce l'ha, e una
 * barra «Modifiche: non dispatchata» su ogni riga del backlog è solo rumore.
 */
export function hasCodeQuestion(
  t: Pick<BoardTask, 'assignedTopicId' | 'deliveryBranch' | 'deliveryCommit' | 'status'>,
): boolean {
  return !!t.assignedTopicId || !!t.deliveryBranch || !!t.deliveryCommit
    || t.status === 'review' || t.status === 'done';
}

/**
 * When the open drawer re-reads its card: the board's row changed its
 * `updatedAt` OR the reason it waits for. A Todo card held by the machine is
 * re-sent without a write when its block changes, its figures are a minute old
 * or it lifts (the tick's floor branch in `task-dispatcher.ts`), so keyed on
 * `updatedAt` alone the drawer kept the block of the moment it was opened while
 * the card beside it had moved on. A short deferral's `min` is left out: it is a
 * countdown from `now`, new at every read of the list, and would re-read the
 * drawer (task, attempts, diff) once a minute for nothing that changed. The
 * memory wait's gigabytes (`need`, `free`, `missing`) and an idle card's age
 * (`n` on `no_agent`) are left out for the same reason: readings, not changes.
 */
export function taskDetailBump(t: Pick<BoardTask, 'updatedAt' | 'queueReason'>): string {
  if (!t.queueReason) return t.updatedAt;
  const { min: _countdown, need: _need, free: _free, missing: _missing, ...params } = t.queueReason.params ?? {};
  if (t.queueReason.kind === 'no_agent') delete params.n;
  return `${t.updatedAt}|${JSON.stringify({ ...t.queueReason, params })}`;
}

export type TaskLandingEvidence = Pick<BoardTask, 'assignedTopicId' | 'deliveryBranch'>
  & Partial<Pick<BoardTask, 'deliveryCommit' | 'deliveryFilesChanged' | 'deliveryUncommittedFiles' | 'landingState'>>;

/** A session or an empty analysis branch is not a delivery to merge. */
export function hasDeliveryToMerge(task: TaskLandingEvidence): boolean {
  return hasCodeToLand(task);
}

/**
 * Nota di revisione ancorata a una riga del diff, in sospeso finché non parte
 * come commento all'agente. Vive qui e non accanto al componente perché è una
 * forma DI DATI della board: la bozza la persiste in ui-state (`boardDrafts`),
 * e `lib/` non può dipendere da `components/`.
 */
export interface DiffNote {
  id: string;
  /** Path `b/` del file, come lo mostra la card del diff. */
  path: string;
  /** Riga a cui è appesa la nota, nel lato indicato da `side`. */
  line: number;
  /** `new` = riga del file dopo la modifica; `old` = riga rimossa. */
  side: 'new' | 'old';
  /** La riga stessa, ricitata all'agente: senza, "riga 42" è ambiguo dopo un edit. */
  code: string;
  /** Testo scritto dall'umano. */
  body: string;
}

/** A project's unpushed state for the Publish control. */
export interface PublishProject {
  projectId: string;
  name: string;
  branch: string;
  ahead: number;
  commits: PublishCommit[];
}

/** One entry of the board index (task-detail project selector). */
export interface BoardProjectRef {
  projectId: string;
  name: string;
  path: string;
}

/** A project that sits under another one (accorpa / separa), in board ids. */
export type { BoardFamilyLink };

const enc = encodeURIComponent;

/** Lo stato della modalità notturna, come lo riporta il server. */
export interface NightStatus {
  enabled: boolean;
  until: string | null;
  startedAt: string | null;
  action: 'off' | 'dispatch' | 'wait' | 'expire';
  reason: string | null;
  load1: number;
  cores: number;
  busySessions: number;
  endsInMs: number | null;
}

/** One project board's rows. `doneLimit` = only the N most recently closed
 *  cards (the other statuses stay whole), and then `doneTotal` says how many
 *  closed ones the board has; without it the list is complete. With it,
 *  `olderPages` asks for that many pages of the closed cards past the cap
 *  (`Infinity` = all of them). */
function listBoardPage(
  projectId: string,
  opts: { status?: TaskStatus; labels?: readonly TaskLabel[]; archived?: boolean; doneLimit?: number; olderPages?: number },
): Promise<{ tasks: BoardTask[]; doneTotal: number | null }> {
  const qs = new URLSearchParams();
  if (opts.status) qs.set('status', opts.status);
  if (opts.labels?.length) qs.set('labels', opts.labels.join(','));
  if (opts.archived) qs.set('archived', '1');
  if (opts.doneLimit !== undefined) qs.set('doneLimit', String(opts.doneLimit));
  return readBoardPages(`/api/boards/${enc(projectId)}/tasks?${qs}`, opts.olderPages ?? 0);
}

type BoardPage = { tasks: BoardTask[]; doneTotal: number | null };

/** The body of one page of a board list. `next` and `headEnd`: `shared/list-page.ts`. */
interface ListPageBody { tasks: BoardTask[]; doneTotal?: number; next?: number | null; headEnd?: number }

/** The pages as last delivered, by URL, with their ETag. A board is re-read on
 *  reconnects and to repair what no frame carried, and mostly gets the same
 *  answer: on 304 the same page is handed out, with nothing to parse. */
const heldPages = new Map<string, { tag: string; body: ListPageBody }>();
/** Room for the pages of a few boards and their filters; the oldest leaves. */
const HELD_PAGES = 64;
/** The rows of a list put together last, so that pages that did not change give back the same array. */
const joined = new Map<string, { pages: ListPageBody[]; page: BoardPage }>();
const JOINED_LISTS = 8;

async function readPageIfChanged(url: string, read?: { ttlMs: number }): Promise<ListPageBody> {
  // A boot read never SENDS the tag: the coalescer shares one request among
  // callers, and a 304 would answer somebody else's rows.
  const held = read ? undefined : heldPages.get(url);
  const init = interfaceInit(held ? { headers: { 'If-None-Match': held.tag } } : undefined);
  const resp = read ? await coalescedFetch(url, init, read) : await apiFetch(url, init);
  if (resp.status === 304 && held) return held.body;
  const body = await parseOrThrow<ListPageBody>(resp);
  const tag = resp.headers.get('ETag');
  heldPages.delete(url);
  if (tag) heldPages.set(url, { tag, body });
  if (heldPages.size > HELD_PAGES) heldPages.delete(heldPages.keys().next().value!);
  return body;
}

/**
 * Every page of a list up to its head, then `olderPages` of what comes after.
 * One list is read a page at a time, so that no answer is large enough to stall
 * the app while it is parsed (FEEDCOST-06). A server that does not page answers
 * the whole list to the first request.
 */
async function readBoardPages(url: string, olderPages: number, read?: { ttlMs: number }): Promise<BoardPage> {
  const pages: ListPageBody[] = [];
  let from: number | null = 0;
  let older = 0;
  while (from !== null) {
    const body: ListPageBody = await readPageIfChanged(`${url}${url.endsWith('?') ? '' : url.includes('?') ? '&' : '?'}from=${from}`, read);
    pages.push(body);
    const next: number | null = body.next ?? null;
    if (body.headEnd !== undefined && from >= body.headEnd) older++;
    if (next !== null && body.headEnd !== undefined && next >= body.headEnd && older >= olderPages) break;
    // A page that does not move forward would be read for ever.
    from = next !== null && next > from ? next : null;
  }
  const key = `${url}#${olderPages}`;
  const last = joined.get(key);
  if (last && last.pages.length === pages.length && pages.every((body, i) => body === last.pages[i])) return last.page;
  // A card that moved while the pages travelled can show on two of them: the later one wins.
  const byId = new Map<string, BoardTask>();
  for (const body of pages) for (const task of body.tasks) byId.set(task.id, task);
  const page = { tasks: [...byId.values()], doneTotal: pages[pages.length - 1]?.doneTotal ?? null };
  joined.delete(key);
  joined.set(key, { pages, page });
  if (joined.size > JOINED_LISTS) joined.delete(joined.keys().next().value!);
  return page;
}

/** One delegated sight-ok close, as the server lists it. */
export interface DelegatedSightOkItem { taskId: string; text: string; note: string; at: string }

/** A write that carries something the person just chose: a refusal may ask for their signature. */
function personWrite(method: string, body: unknown, gesture: boolean): RequestInit {
  const init: RequestInit & { personGesture?: true } = { method, body: JSON.stringify(body), ...(gesture ? { personGesture: true as const } : {}) };
  return init;
}

/** A ready pull request no card carries: who looks at it and the next step. */
export interface PullToMerge { projectId: string; number: number; title: string; url: string; owner: string; next: 'review' | 'merge' | 'fix_review'; since: number }

/** The board's card count by who had to step in (`server/services/card-autonomy.ts`). */
export interface CardAutonomyTotals { total: number; noPerson: number; alone: number; aloneNoReview: number; aloneClockReview: number; chat: number; person: number; unattributed: number }

export const boardApi = {
  /** `archived: true` = SOLO l'archivio di questa board (come `list({archived})`
   *  sui progetti). Assente = i vivi, cioè la board di sempre. */
  list: (projectId: string, status?: TaskStatus, labels?: readonly TaskLabel[], opts?: { archived?: boolean }) =>
    listBoardPage(projectId, { status, labels, archived: opts?.archived }).then(r => r.tasks),
  listPage: listBoardPage,
  /** Riscrive l'INTERO insieme di etichette (PUT): la board manda ciò che vuole
   *  vedere, quindi togliere l'ultima etichetta è una chiamata come le altre.
   *  Da qui `invisibile` si può scrivere — questa è la porta umana. */
  setLabels: (projectId: string, taskId: string, labels: readonly TaskLabel[]) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/labels`, {
      method: 'PUT', body: JSON.stringify({ labels }),
    }),
  /**
   * The global cross-project feed (GET /api/all-boards/tasks). Read-only list;
   * each task carries its own `projectId`, so per-task mutations route back
   * through the normal project-scoped endpoints via that id.
   *
   * `read` is the boot's opt-in to the app-wide coalescer (`BOOT_READ_TTL_MS`):
   * the mount read and the socket-open re-read of `useGlobalBoard` land a few
   * hundred ms apart and are the same question. WITHOUT it the read goes to the
   * network, and that is the default on purpose: a read that answers a
   * `task:*` event asked "what is the state AFTER this event", and an answer
   * from before the event — however young — is the wrong one. With the TTL on
   * every read, a burst's tail read handed back the pre-burst snapshot and the
   * board stayed behind with no later event to correct it.
   */
  listAll: (status?: TaskStatus, read?: { ttlMs: number }) =>
    status
      ? req<{ tasks: BoardTask[] }>(`/all-boards/tasks?status=${status}`, undefined, read).then(r => r.tasks)
      : readFeed(read),
  sessionPeek: (taskId: string) =>
    req<{ peek: import('../../../shared/task-session-peek').TaskSessionPeek | null }>(`/all-boards/tasks/${enc(taskId)}/peek`).then(r => r.peek),
  /**
   * LA PORTA UNICA «da un id al suo task, a qualunque profondità».
   *
   * `listAll` è `rootsOnly` — le colonne mostrano le radici, gli step vivono
   * nell'albero del genitore — quindi `(await listAll()).find(t => t.id === id)`
   * è `undefined` per QUALSIASI sottotask, e chi lo usava come risolutore
   * (drawer, deep-link `/task/<id>`, click su una notifica) non arrivava a
   * niente. Questa è la sola funzione da chiamare quando si ha in mano un id e
   * si vuole il suo task: non filtra per profondità né per progetto.
   *
   * `null` = quell'id non esiste (risposta, non errore: il server risponde 200).
   * Un rifiuto della promise è un guasto di TRASPORTO — chi aspetta un deep-link
   * deve poterli distinguere: sul primo smette, sul secondo riprova.
   */
  resolve: (taskId: string) =>
    req<{ task: BoardTask | null }>(`/all-boards/tasks/${enc(taskId)}`).then(r => r.task ?? null),
  create: (projectId: string, body: CreateTaskBody) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks`, { method: 'POST', body: JSON.stringify(body) }),
  /** "Dove va questo testo?" — sola lettura, non tocca un solo task. */
  suggestLink: (projectId: string, text: string, description?: string | null) =>
    req<{ proposal: LinkProposal | null }>(`/boards/${enc(projectId)}/intake/suggest`, {
      method: 'POST', body: JSON.stringify({ text, description }),
    }).then(r => r.proposal),
  get: (projectId: string, taskId: string) =>
    req<TaskWithThread>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}`),
  /** THE CHILDREN ALONE: what a card showing «n/m» and the work chips needs,
   *  without the thread. The whole body carries every comment too (664 KB out
   *  of the 1,1 MB a board mount cost on 2026-09-07) and the card throws them
   *  away. The children stay WHOLE `BoardTask`: the chips read `subtaskWork`
   *  and `queueReason`, which a reduced shape would not carry. */
  getChildren: (projectId: string, taskId: string) =>
    req<{ children: BoardTask[] }>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}?fields=children`)
      .then(r => r.children ?? []),
  update: (projectId: string, taskId: string, patch: UpdateTaskBody) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}`, personWrite('PATCH', patch, 'autoMergeIntent' in patch)),
  archive: (projectId: string, taskId: string) =>
    req<{ ok: boolean }>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}`, { method: 'DELETE' }),
  /** Il ritorno dalla DELETE: riporta la card sulla board, col suo sottoalbero e
   *  la sua colonna. Rotta a sé, come per i progetti — la PATCH non archivia e
   *  quindi non disarchivia. */
  restore: (projectId: string, taskId: string) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/restore`, { method: 'POST' }),
  /** `quiet` = ANNOTAZIONE, non consegna: il commento si salva e si vede, ma il
   *  server si ferma lì. Nessun reject, nessun resume, la card non si muove.
   *  Senza, un commento su una card in review RIMANDA il task all'agent.
   *
   *  `answerTo` = the id of the question comment this is an answer to. The yes
   *  belongs to THAT question: if another one is open on the server by now, the
   *  answer is not delivered and stays a note, instead of counting as consent
   *  for a message nobody read. */
  comment: (projectId: string, taskId: string, content: string, opts?: { mentions?: string[]; media?: string[]; quiet?: boolean; answerTo?: string }) =>
    req<import('../../../shared/task-comment-ack').TaskCommentAcknowledgement>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/comments`, { method: 'POST', body: JSON.stringify({ content, mentions: opts?.mentions, media: opts?.media, quiet: opts?.quiet, answerTo: opts?.answerTo }) }),
  /** The answers to what a card asks while its agent works, all in one call. `change`: it replaces the answer already given.
   *  409 `question_closed` when one is gone. */
  answer: (projectId: string, taskId: string, answers: readonly { id: string; answer: string; change?: boolean }[]) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/answers`, { method: 'POST', body: JSON.stringify({ answers }) }),
  /** `force` scavalca il gate sui checks rossi: è una scelta esplicita dell'umano,
   *  mai il default (il server risponde 409 `checks_failed` senza). */
  review: (projectId: string, taskId: string, decision: 'approve' | 'reject', comment?: string, opts?: { force?: boolean; answerTo?: string; said?: string }) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/review`, { method: 'POST', body: JSON.stringify({ decision, comment, force: opts?.force, answerTo: opts?.answerTo, said: opts?.said }) }),
  /** Land the task's branch on main (accept if still in review, then merge locally
   *  + rebuild). Explicit, decoupled from approve — never pushes online.
   *  Risponde `202`: il land è ACCODATO, non ancora avvenuto — `landing` dice in
   *  quanti ha davanti, e `landStatus` com'è finito.
   *  `force` overrides the same red-checks gate `review` has: landing contains
   *  the acceptance and merges onto main on top of it, so it could not stay the
   *  one gesture with no gate. */
  land: (projectId: string, taskId: string, opts?: { force?: boolean; answerTo?: string; said?: string }) =>
    req<BoardTask & { landing: LandingTicket }>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/land`, { method: 'POST', body: JSON.stringify({ force: opts?.force, answerTo: opts?.answerTo, said: opts?.said }) }),
  /** L'esito del land richiesto per questo task (404 se non ne è mai stato chiesto uno). */
  landStatus: (projectId: string, taskId: string) =>
    req<{ landing: LandingTicket; pending: number }>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/land`),
  /** Confirm a proposed deploy (board setting `deployCommand`): runs the command
   *  in the project's main checkout. Never automatic — this IS the human click. */
  deploy: (projectId: string, taskId: string) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/deploy`, { method: 'POST', body: JSON.stringify({}) }),
  /**
   * «Ricattura evidenza» su una card GIÀ in review: riavvia l'anteprima dal suo
   * worktree e la rifotografa. Non sveglia l'agent, non consuma un tentativo, non
   * muove il task di colonna — e se non è possibile, il motivo arriva nel thread
   * come review-note. Può metterci decine di secondi (boot + screenshot).
   */
  recapturePreview: (projectId: string, taskId: string) =>
    req<{ task: BoardTask; previewImage: string | null; outputUrl: string | null }>(
      `/boards/${enc(projectId)}/tasks/${enc(taskId)}/preview`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  /** Move a root task (and its subtree) to another board. */
  move: (projectId: string, taskId: string, toProjectId: string) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/move`, { method: 'POST', body: JSON.stringify({ toProjectId }) }),
  /** Start anyway: starts a card queued for memory NOW. It skips only the
   *  memory threshold: disk, spend and CPU still apply (409 if the card is not
   *  waiting for memory or the seat is already taken). */
  startAnyway: (projectId: string, taskId: string) =>
    req<{ task: BoardTask }>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/start-anyway`, { method: 'POST' }),
  /** Stop a running dispatch: parks the task and aborts the agent's turn. */
  stop: (projectId: string, taskId: string) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/stop`, { method: 'POST', body: JSON.stringify({}) }),
  /** Every board the server can resolve (the project selector's options), più
   *  `newProjectDir`: la cartella in cui nascerebbe un progetto creato per
   *  nome. È dedotta lato server, e va MOSTRATA prima di creare. */
  projects: () =>
    req<{ projects: BoardProjectRef[]; labelOnly?: BoardProjectRef[]; newProjectDir: string | null; families?: BoardFamilyLink[]; orphanedMembers?: string[] }>('/all-boards/projects'),
  /** Per-project commits on the current branch not yet pushed — feeds the Publish control.
   *  `commits` is the exact list a push would ship (newest first, capped at 50). */
  toMerge: () =>
    req<{ items: PullToMerge[] }>('/all-boards/to-merge').then(r => r.items),
  publishStatus: () =>
    req<{ projects: PublishProject[] }>('/all-boards/publish-status').then(r => r.projects),
  /** Push a project's current branch to its remote (triggers deploy CI where configured). */
  publish: (projectId: string) =>
    req<{ ok: boolean; branch: string; output?: string; error?: string; code?: string }>(`/boards/${enc(projectId)}/publish`, { method: 'POST', body: JSON.stringify({}) }),
  /** Unified diff of the commits a publish would push (what ships). */
  publishDiff: (projectId: string) =>
    req<DiffBundle>(`/boards/${enc(projectId)}/publish-diff`),
  /** Unified diff of what a dispatched task changed in its isolated worktree.
   *  `attemptId` sposta la lettura su UN tentativo del fan-out invece che sul
   *  task: è così che si confrontano N alternative prima di sceglierne una. */
  taskDiff: (projectId: string, taskId: string, attemptId?: string) =>
    req<DiffBundle>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/diff${attemptId ? `?attempt=${enc(attemptId)}` : ''}`),
  /** The patch of ONE file on the bundle's range: how a file left past the
   *  payload cap gets read, and with `full` the whole file as context. A
   *  rename's `origPath` goes along, or git reads the file as new. */
  diffFile: (source: DiffPanelSource, path: string, opts?: { full?: boolean; origPath?: string }) => {
    const r = diffRoute(source);
    const orig = opts?.origPath ? `&orig=${enc(opts.origPath)}` : '';
    return req<{ path: string; patch: string; truncated: boolean }>(`${r.path}?file=${enc(path)}${orig}${opts?.full ? '&context=full' : ''}${r.extra}`);
  },
  /** I tentativi paralleli di un fan-out. Lista vuota = task dispatchato normalmente. */
  attempts: (projectId: string, taskId: string) =>
    req<{ attempts: TaskAttempt[] }>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/attempts`).then(r => r.attempts),
  /** Sceglie il vincitore: il task punta al suo worktree, gli altri vengono buttati. */
  selectAttempt: (projectId: string, taskId: string, attemptId: string) =>
    req<{ task: BoardTask; attempts: TaskAttempt[] }>(
      `/boards/${enc(projectId)}/tasks/${enc(taskId)}/attempts/${enc(attemptId)}/select`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  /** Scaffold a NEW workspace project (dir + CLAUDE.md); 409 on name collision. */
  createProject: (name: string) =>
    req<BoardProjectRef>('/all-boards/projects', { method: 'POST', body: JSON.stringify({ name }) }),
  getSettings: (projectId: string) =>
    req<BoardSettings>(`/boards/${enc(projectId)}/settings`),
  /** The board's workflow: its columns, which preset, and whether it is chosen HERE (`own`) or inherited. */
  getWorkflow: (projectId: string) =>
    req<BoardWorkflowView>(`/boards/${enc(projectId)}/workflow`),
  /** Write the workflow's rules; only the keys present change, `null` = inherit. */
  setWorkflowRules: (projectId: string, patch: WorkflowRulesRow) =>
    req<BoardWorkflowView>(`/boards/${enc(projectId)}/workflow`, { method: 'PUT', body: JSON.stringify(patch) }),
  updateSettings: (projectId: string, patch: BoardSettingsPatch) =>
    req<BoardSettings>(`/boards/${enc(projectId)}/settings`, { method: 'PATCH', personGesture: true, body: JSON.stringify(patch) }),
  /** Who does each step (KANBAN-RECON-03, 04). Everything here is the person's own gesture. */
  boardStepOwners: (projectId: string) =>
    req<{ choices: StepChoices; autoMerge: boolean }>(`/boards/${enc(projectId)}/step-owners`),
  setBoardStepOwner: (projectId: string, step: Step, owner: StepOwner | null) =>
    req<{ choices: StepChoices; autoMerge: boolean }>(`/boards/${enc(projectId)}/step-owners`, personWrite('PUT', { step, owner }, true)),
  setStepOwner: (projectId: string, taskId: string, step: Step, owner: StepOwner | null) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/step-owners`, personWrite('PUT', { step, owner }, true)),
  takeCard: (projectId: string, taskId: string) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/take`, personWrite('POST', {}, true)),
  giveCardBack: (projectId: string, taskId: string) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/give-back`, personWrite('POST', {}, true)),
  clearReview: (projectId: string, taskId: string) =>
    req<BoardTask>(`/boards/${enc(projectId)}/tasks/${enc(taskId)}/review-ok`, personWrite('POST', {}, true)),
  /**
   * Lo stato della modalità notturna di una board: accesa sì, ma sta dispacciando
   * o aspettando, e perché. Passa dallo STESSO calcolo del gate del dispatcher,
   * quindi l'interfaccia non può dire una cosa diversa da quella che succede.
   */
  nightStatus: (projectId: string) =>
    req<NightStatus>(`/boards/${enc(projectId)}/night-status`),
  /** Cards of the last 7 days that reached `done` on their own. */
  cardAutonomy: (projectId: string) =>
    req<CardAutonomyTotals>(`/boards/${enc(projectId)}/autonomy`),
  /** Every close an independent reviewer gave in place of the person, newest first. */
  delegatedSightOks: (projectId: string) =>
    req<{ items: DelegatedSightOkItem[] }>(`/boards/${enc(projectId)}/delegated-sight-oks`).then((r) => r.items),
  /** Recommended auto concurrency cap for this machine right now (CPU/load). */
  dispatchCapacity: () =>
    req<DispatchCapacity>('/system/dispatch-capacity'),
  /** The GLOBAL auto-dispatch switch (one for every board, incl. the global one). */
  getGlobalDispatch: () =>
    req<{ autoDispatch: boolean }>('/all-boards/settings').then(r => r.autoDispatch),
  setGlobalDispatch: (autoDispatch: boolean) =>
    req<{ autoDispatch: boolean }>('/all-boards/settings', { method: 'PATCH', body: JSON.stringify({ autoDispatch }) }).then(r => r.autoDispatch),
  /** GLOBAL settings: auto-dispatch switch + the ONE machine-wide cap (auto/number). */
  getGlobalSettings: () =>
    req<GlobalSettings>('/all-boards/settings'),
  /** Update the machine-wide cap: `auto` toggle and/or a fixed `max` number,
   *  plus the brake's mode and its budget (KANBAN-75). Same row, same PATCH: a
   *  mode written through another door would be a second writer. */
  setGlobalCap: (patch: GlobalCapPatch) =>
    req<GlobalSettings>('/all-boards/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        ...(patch.auto !== undefined ? { maxAgentsAuto: patch.auto } : {}),
        ...(patch.max !== undefined ? { maxAgents: patch.max } : {}),
        ...(patch.mode !== undefined ? { maxAgentsMode: patch.mode } : {}),
        ...(patch.budgetShare !== undefined ? { budgetShare: patch.budgetShare } : {}),
        ...(patch.checksMemFloorGB !== undefined ? { checksMemFloorGB: patch.checksMemFloorGB } : {}),
      }),
    }),
  /** Write the default engine and fallback order every board inherits (row '*'). */
  setDispatchDefaults: (patch: Partial<DispatchDefaults>) =>
    req<GlobalSettings>('/all-boards/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  /** Write the SPEND caps (a person, from the settings). Zero clears a cap: it
   *  is the same door as the concurrency cap, row '*'. */
  setSpendCaps: (patch: { perTaskCents?: number; perDayCents?: number }) =>
    req<GlobalSettings>('/all-boards/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        ...(patch.perTaskCents !== undefined ? { agentCostCapCents: patch.perTaskCents } : {}),
        ...(patch.perDayCents !== undefined ? { agentCostLimit24h: { value: patch.perDayCents, unit: 'currency' as const } } : {}),
      }),
    }),
};

// ── Server-persisted drafts ──────────────────────────────────────────────────
// A half-written task or reply is work too: drafts live in the generic
// ui-state store (LWW), so they survive reloads/app restarts and follow the
// user across clients. Writes are debounced per key; failures are silent
// (the in-memory text is never blocked on the network).

export interface ComposerDraft {
  text: string;
  model: string | null;
  prio: number | null;
  planFirst: boolean;
  /**
   * La colonna in cui nascerà il task (Todo o Backlog). Facoltativo: le bozze
   * scritte prima che la scelta esistesse non ce l'hanno, e per loro l'assenza
   * vale Todo, cioè quello che il composer faceva sempre.
   */
  status?: TaskStatus;
}


const REVIEW_NOTES_KEY = 'board-review-notes';
/** Più basso del cap delle bozze: una review in sospeso è per definizione una alla volta. */
const REVIEW_NOTES_CAP = 10;
let reviewNotesCache: Record<string, DiffNote[]> | null = null;

export const boardDrafts = {
  getComposer: () => uiGet<ComposerDraft>('board-composer-draft'),
  putComposer: (d: ComposerDraft) => uiPutDebounced('board-composer-draft', d),
  /** Immediate clear (submit) — no debounce window to resurrect the sent text. */
  clearComposer: () => uiPutDebounced('board-composer-draft', { text: '', model: null, prio: null, planFirst: false, status: 'todo' }, 0),

  /** Note di revisione ancorate al diff, in sospeso finché non si spediscono. */
  async getReviewNotes(taskId: string): Promise<DiffNote[]> {
    if (!reviewNotesCache) reviewNotesCache = (await uiGet<Record<string, DiffNote[]>>(REVIEW_NOTES_KEY)) ?? {};
    return reviewNotesCache[taskId] ?? [];
  },
  putReviewNotes(taskId: string, notes: DiffNote[]): void {
    if (!reviewNotesCache) reviewNotesCache = {};
    if (notes.length) reviewNotesCache[taskId] = notes;
    else delete reviewNotesCache[taskId];
    const keys = Object.keys(reviewNotesCache);
    for (let i = 0; i < keys.length - REVIEW_NOTES_CAP; i++) delete reviewNotesCache[keys[i]];
    // Svuotare è immediato: dopo l'invio non deve esistere una finestra in cui
    // un reload resuscita note già spedite.
    uiPutDebounced(REVIEW_NOTES_KEY, reviewNotesCache, notes.length ? 800 : 0);
  },
};
