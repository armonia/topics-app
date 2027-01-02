/**
 * boardTasksStore — le righe della board di TUTTI i progetti, tenute UNA volta
 * per documento e lette da chiunque le mostri.
 *
 * Perché uno store e non un hook con lo stato dentro. Il feed globale
 * (`GET /api/all-boards/tasks`) lo carica `useGlobalBoard`, montato in App, e
 * lo riaggiorna a ogni evento `task:*` del WebSocket. Finché quello stato
 * viveva dentro l'hook, ogni superficie che volesse gli stessi numeri doveva
 * montare l'hook — cioè una SECONDA fetch e una seconda sottoscrizione, con la
 * possibilità concreta di due risposte diverse nello stesso istante. Le tab
 * della board sono N (una per barra, e le barre sono una per gruppo di split),
 * quindi il conto non è due: è N.
 *
 * Qui la fetch resta una sola, dov'era — `useGlobalBoard` SCRIVE — e chi legge
 * si limita a sottoscrivere. Nessun lettore fa partire richieste: se il
 * proprietario non è montato, i lettori vedono la lista vuota, che è anche la
 * verità («non lo so ancora») per una superficie che al massimo non disegna un
 * numero.
 */
import { useSyncExternalStore } from 'react';
import { cardIsMetered } from './meterReading';
import { sameJsonValue } from './sameJsonValue';
import { applyTaskFrame, type FrameEffect, type TaskFrame } from './boardFrames';
import type { BoardTask } from './board';
import { readBoardRowsCache, writeBoardRowsCache } from './boardRowsCache';
import { toFeedTask } from '../../../shared/board-feed';
import { findByTaskRef } from '../../../shared/task-tool';

/** The scope of the cross-project feed inside the rows cache. */
export const ALL_BOARDS_SCOPE = 'all';

// THE SEED. Read at module load, so the first render of a board already has
// rows in its hands instead of empty columns waiting for a fetch. `loaded` goes
// with them: a seeded list is a list, and the waiting state is for a board that
// has never seen anything. The fetch leaves anyway and overwrites this.
const seeded = typeof localStorage === 'undefined' ? null : readBoardRowsCache(ALL_BOARDS_SCOPE);
let tasks: readonly BoardTask[] = seeded ?? [];
let loaded = seeded !== null;
/**
 * The last read of the feed did NOT arrive, and the rows above are the ones
 * from before it.
 *
 * It sits next to `loaded` because they answer two different questions and a
 * board asks both: `loaded` says whether the waiting ring can stop, this one
 * says whether what is on screen is the answer of NOW. Confusing them is the
 * defect this line closes: the seed read from the local copy is born
 * `loaded = true`, so on a failed read the cross-project board drew yesterday's
 * columns exactly the way it draws the ones from a second ago. The project
 * twin (`useBoardFeed`) already did the right thing - it keeps the rows AND
 * raises the message - and this is the half that was missing here.
 */
let error: string | null = null;
const listeners = new Set<() => void>();

/** La lista, o quella vuota finché la prima lettura non è tornata. */
export function getBoardTasks(): readonly BoardTask[] {
  return tasks;
}

/**
 * `false` = nessuna lettura è ancora tornata, quindi la lista vuota qui sopra
 * significa «non lo so», non «non ci sono task». Chi disegna un numero può
 * ignorare la differenza; chi disegna una BOARD no: senza questo, aprirla
 * mostrava le colonne vuote per il tempo della prima fetch invece del giro
 * d'attesa.
 */
export function hasLoadedBoardTasks(): boolean {
  return loaded;
}

/** Publish changed rows immediately. A repeated feed keeps its identities, so
 * subscribers and the first-frame cache pay only for real changes. Matched by
 * id, not by place: one new card on top is not a change to every card under it. */
export function setBoardTasks(next: readonly BoardTask[]): void {
  const held = new Map(tasks.map((row) => [row.id, row]));
  const reconciled = next.map((row) => {
    const own = held.get(row.id);
    return own && sameJsonValue(own, row) ? own : row;
  });
  const unchanged = reconciled.length === tasks.length && reconciled.every((row, i) => row === tasks[i]);
  // IDENTICAL ROWS ARE STILL AN ANSWER. The bail-out exists so a repeated feed
  // does not redraw and does not rewrite the cache; what it must not also
  // swallow is the fact that the read CAME BACK. A board that failed and is
  // then fed the same rows again HAS changed state - the message has to go -
  // so a pending failure disarms the bail-out.
  if (unchanged && loaded && error === null) return;
  if (!unchanged) tasks = reconciled;
  loaded = true;
  // The read answered: whatever the board was saying about the previous
  // failure stops being true here. An EMPTY `next` included - that is the
  // legitimate "read it, there is nothing" case, which has nothing to report.
  error = null;
  // The write stays THROTTLED (main's writer, kept over the direct call this
  // branch was written against): the rows change on every streamed frame, and
  // WebKit's journal grows with the number of rewrites, not with the bytes.
  // Serialization is deferred with it, and the last snapshot is flushed on
  // pagehide / document-hidden.
  writeBoardRowsCache(ALL_BOARDS_SCOPE, tasks);
  listeners.forEach((cb) => cb());
}

/**
 * A read did NOT come back (network down, a server restarting): the rows stay
 * the ones from before, and the board says so.
 *
 * TWO THINGS, AND THEY MUST STAY APART. The first is that the waiting can
 * stop: without it, a board waiting for its first read would spin on the
 * waiting ring forever instead of showing its columns, which is the one state
 * that says nothing at all. The second is the message, and that is the half
 * that was missing: stopping the ring without saying why turns a failure into
 * a board that merely looks quiet.
 *
 * This is NOT the "read it, there is nothing" case: that one goes through
 * `setBoardTasks([])`, which settles the same way but clears the error,
 * because a genuinely empty board has nothing to report. This function
 * replaced `markBoardTasksSettled`, which did only the first half and was
 * called from exactly one place - the failure - so its name promised
 * "settled" to whoever read `useGlobalBoard` while hiding that what it was
 * settling on was a failure.
 */
export function markBoardTasksFailed(message: string): void {
  if (loaded && error === message) return;
  loaded = true;
  error = message;
  listeners.forEach((cb) => cb());
}

/** Did the last read of the cross-project feed fail? Then this is why. */
export function getBoardTasksError(): string | null {
  return error;
}

/**
 * La patch OTTIMISTA di una riga sola, da chi l'ha appena scritta al server.
 *
 * Passa da qui e non da una copia locale della superficie: da quando la board
 * generale legge queste righe, una copia locale verrebbe sovrascritta dalla
 * prima rilettura del feed — e nel frattempo le due superfici mostrerebbero la
 * stessa card in due colonne diverse. Un id che non c'è non sveglia nessuno.
 */
export function patchBoardTask(id: string, patch: Partial<BoardTask>): void {
  const i = tasks.findIndex((t) => t.id === id);
  if (i < 0) return;
  const row = tasks[i];
  // The feed does not carry some fields (`shared/board-feed.ts`), and a frame
  // or a write's answer does. Taken as they come, they would give the row keys
  // the next read does not have, and that read would republish a board that
  // did not change.
  const lean = toFeedTask(patch) as Partial<BoardTask>;
  const keys = Object.keys(lean) as (keyof BoardTask)[];
  if (keys.every((key) => Object.hasOwn(row, key) && sameJsonValue(row[key], lean[key]))) return;
  const next = tasks.slice();
  next[i] = { ...row, ...lean };
  setBoardTasks(next);
}

/**
 * Writes a `task:*` frame into the store instead of reading the feed again
 * (FEEDCOST-07). The answer says what is still owed (`boardFrames.ts`).
 */
export function applyBoardFrame(frame: TaskFrame): FrameEffect {
  // With nothing read yet there are no rows to write into.
  if (!loaded) return 'read';
  const out = applyTaskFrame(tasks, frame, { onBoard: () => true, archived: false, lean: (task) => toFeedTask(task) as Partial<BoardTask> });
  if (out.rows !== tasks) setBoardTasks(out.rows);
  return out.effect;
}

export function subscribeBoardTasks(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/**
 * Il proprietario del feed registra qui la sua rilettura, così un LETTORE può
 * chiederne una senza aprire una seconda fetch (che è esattamente ciò che
 * questo store esiste per impedire): la richiesta finisce nel coalescer del
 * proprietario, quindi una raffica di richiedenti costa comunque una lettura.
 *
 * Senza proprietario montato non succede niente, ed è la risposta giusta: chi
 * chiede è una superficie che al massimo resta ferma un momento in più.
 */
let refresher: (() => void) | null = null;

/** Ritorna la disiscrizione: sgancia SOLO se il proprietario è ancora questo. */
export function setBoardTasksRefresher(fn: () => void): () => void {
  refresher = fn;
  return () => { if (refresher === fn) refresher = null; };
}

export function requestBoardTasksRefresh(): void {
  refresher?.();
}

/** @internal Solo per i test: riporta lo store allo stato di boot. */
export function __resetBoardTasks(): void {
  tasks = [];
  loaded = false;
  error = null;
  refresher = null;
  listeners.clear();
  answered = null;
  marked = null;
}

/** Le righe della board, reattive. */
const EMPTY_TASKS: readonly BoardTask[] = [];
const noSubscription = () => () => {};
const noTasks = () => EMPTY_TASKS;
const notLoaded = () => false;

/**
 * The cards answered here and not yet seen by the server: marked on the rows every count is made of, so an answer
 * leaves all the numbers at the same instant, and «Undo» puts it back in all of them.
 */
type AnsweredTest = (task: BoardTask) => boolean;
let answered: AnsweredTest | null = null;
let marked: { of: readonly BoardTask[]; by: AnsweredTest; rows: readonly BoardTask[] } | null = null;

export function setAnsweredCards(test: AnsweredTest | null): void {
  answered = test;
  listeners.forEach((cb) => cb());
}

export function getCountedTasks(): readonly BoardTask[] {
  if (!answered) return tasks;
  if (marked?.of !== tasks || marked.by !== answered) marked = { of: tasks, by: answered, rows: tasks.map((t) => (answered!(t) ? { ...t, answeredHere: true } : t)) };
  return marked.rows;
}

export function useBoardTasks(enabled = true): readonly BoardTask[] {
  return useSyncExternalStore(
    enabled ? subscribeBoardTasks : noSubscription,
    enabled ? getCountedTasks : noTasks,
    enabled ? getCountedTasks : noTasks,
  );
}

/**
 * What the list says to ONE reader, waking it only when the answer changes: a
 * row that asks a yes or a number of the whole board is not drawn again at every
 * card that moves (FEEDCOST-11).
 */
export function useBoardTasksSelect<T extends string | number | boolean>(select: (tasks: readonly BoardTask[]) => T): T {
  // The counted rows: a card answered here is out of this number too, at once.
  const read = () => select(getCountedTasks());
  return useSyncExternalStore(subscribeBoardTasks, read, read);
}

// One index per list, so the rows of the column that ask share a single pass over it.
let indexedList: readonly BoardTask[] | null = null;
let cardByChat: ReadonlyMap<string, BoardTask> = new Map();

function cardOfChat(topicId: string): BoardTask | null {
  if (indexedList !== tasks) {
    indexedList = tasks;
    const byChat = new Map<string, BoardTask>();
    // A failed card has let go of its agent: what is left is the chat it worked in (`topicId`).
    for (const t of tasks) if (t.dispatchState === 'failed' && t.status !== 'done' && t.topicId && cardIsMetered(t)) byChat.set(t.topicId, t);
    // Work going on wins over an old failure in the same chat.
    for (const t of tasks) if (t.status === 'in_progress' && t.assignedTopicId) byChat.set(t.assignedTopicId, t);
    cardByChat = byChat;
  }
  return cardByChat.get(topicId) ?? null;
}

/** The card this chat works for, or failed at, or `null`. Wakes the caller only when that card changes. */
export function useCardOfChat(topicId: string | undefined): BoardTask | null {
  const read = () => (topicId ? cardOfChat(topicId) : null);
  return useSyncExternalStore(topicId ? subscribeBoardTasks : noSubscription, read, read);
}

/** «La prima lettura è tornata?», reattivo (vedi `hasLoadedBoardTasks`). */
export function useBoardTasksLoaded(enabled = true): boolean {
  return useSyncExternalStore(
    enabled ? subscribeBoardTasks : noSubscription,
    enabled ? hasLoadedBoardTasks : notLoaded,
    enabled ? hasLoadedBoardTasks : notLoaded,
  );
}

const noError = () => null;

/** "Did the last read fail?", reactive (see `getBoardTasksError`).
 *
 *  `enabled` like its two siblings, and for the same measured reason: a pane
 *  in project mode does not read this store, and subscribing it anyway puts a
 *  callback on every frame of a board it is not showing. */
export function useBoardTasksError(enabled = true): string | null {
  return useSyncExternalStore(
    enabled ? subscribeBoardTasks : noSubscription,
    enabled ? getBoardTasksError : noError,
    enabled ? getBoardTasksError : noError,
  );
}

/**
 * A card call's row names the card by its title, which the board knows and the
 * call often does not. A string snapshot, so a row re-renders only when the
 * title changes.
 */
export function useCardNamedByTitle<T extends { summary?: string }>(detail: { type: string; taskId?: string }, label: T): T {
  const ref = detail.type === 'task_card' ? detail.taskId : undefined;
  const read = () => findByTaskRef(getBoardTasks(), ref)?.text;
  const title = useSyncExternalStore(ref ? subscribeBoardTasks : noSubscription, read, read);
  return title ? { ...label, summary: title } : label;
}
