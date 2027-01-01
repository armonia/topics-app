/**
 * WHAT WAS JUST DECIDED ON THE BOARD, card by card, until the board has caught up.
 *
 * Two rules live here. A card just answered keeps its place for a few seconds: were it to leave at once, the button of
 * the next card would slide under the finger and the second tap would answer the wrong question. And what cannot be
 * undone leaves only after `HOLD_MS`, with an «Undo» on the card.
 *
 * Nothing is written anywhere: a held choice is this window's memory and its timer. Closing the board, the tab or the
 * app inside those seconds means it never left, and the card is as it was.
 */
import { setAnsweredCards } from '../lib/boardTasksStore';
import { useCallback, useEffect, useId, useMemo, useSyncExternalStore } from 'react';
import { cardTurns, type TurnCard } from '../../../shared/person-turns';
import type { BoardTask } from '../lib/board';

/** The pause before a choice that cannot be undone. */
export const HOLD_MS = 5_000;
/** How long an answered card keeps its place, with «Change» on it. */
export const SETTLE_MS = 6_000;
/** A choice that waited its pause and cannot be changed: the time to read that it has left. */
export const LEFT_MS = 1_500;
/** A timer this late slept with the machine: nobody is looking at the card any more. */
const SLEPT_MS = 5_000;

export interface CardDecision {
  /** The card as it was when it was decided: what is drawn in its place. */
  task: BoardTask;
  question: string;
  /** The choice, as a person reads it. */
  said: string;
  /** What happens now that it has left: «the agent goes on». */
  next: string;
  /** The words that were sent, for a later correction. */
  words?: string;
  /** `held` waits, `sent` can still be changed, `changing` shows the answers again. */
  phase: 'held' | 'sending' | 'sent' | 'changing';
  /** Can it be changed once it has left? */
  changeable: boolean;
  /** When the hold ends, or the card leaves its place. */
  until: number;
  /** The card's height when it was decided: it keeps it, so what is under it does not move. */
  height?: number;
}

export interface NewDecision extends Pick<CardDecision, 'task' | 'question' | 'said' | 'next' | 'words' | 'changeable' | 'height'> {
  /** It cannot be undone: it leaves after `HOLD_MS`. */
  hold: boolean;
  /** How long it is held, where the pause is not `HOLD_MS`. */
  holdMs?: number;
  /** Sends it. `false`: it was refused, and the card already says why. */
  send: () => Promise<boolean>;
}

type Order = ReadonlyMap<string, string>;

let decisions: ReadonlyMap<string, CardDecision> = new Map();
/** The rows each open board was given last. */
const feeds = new Map<string, readonly BoardTask[]>();
/**
 * The last word of every review card when the first decision was made. The column is ordered by it, newest first, and a
 * card the server touches meanwhile would climb and push the others under the finger.
 */
let order: Order = new Map();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

export const orderOf = (tasks: readonly BoardTask[]): Order => new Map(tasks.filter((t) => t.status === 'review').map((t) => [t.id, t.updatedAt]));

function write(id: string, next: CardDecision | null): void {
  const map = new Map(decisions);
  if (next && map.size === 0) order = orderOf([...feeds.values()].flat());
  if (next) map.set(id, next); else map.delete(id);
  decisions = map;
  // The same instant for every number: the feed the Board button, the bell and the projects read marks these too.
  const gone = new Set([...map].filter(([, d]) => d.phase !== 'changing').map(([key]) => key));
  setAnsweredCards(gone.size ? (t) => gone.has(t.id) : null);
  for (const l of listeners) l();
}

function later(id: string, ms: number, run: () => void): void {
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => { timers.delete(id); run(); }, ms));
}

/** The card goes back to what the server says of it. */
export function dropDecision(id: string): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (decisions.has(id)) write(id, null);
}

async function leave(id: string, d: CardDecision, send: NewDecision['send']): Promise<void> {
  write(id, { ...d, phase: 'sending' });
  let ok = false;
  try { ok = await send(); } finally {
    if (decisions.get(id)?.phase === 'sending') {
      if (ok) {
        const stays = d.changeable ? SETTLE_MS : LEFT_MS;
        write(id, { ...d, phase: 'sent', until: Date.now() + stays });
        later(id, stays, () => dropDecision(id));
      } else dropDecision(id);
    }
  }
}

export function decide({ hold, holdMs = HOLD_MS, send, ...said }: NewDecision): void {
  const id = said.task.id;
  if (['held', 'sending'].includes(decisions.get(id)?.phase ?? '')) return;
  // Answered again: the choice that never left is history.
  if (unsent.some((u) => u.id === id)) forgetUnsent(id);
  const d: CardDecision = { ...said, phase: 'held', until: Date.now() + holdMs };
  if (!hold) { void leave(id, d, send); return; }
  write(id, d);
  later(id, holdMs, () => {
    if (Date.now() > d.until + SLEPT_MS) dropDecision(id);
    else void leave(id, d, send);
  });
}

/** «Change»: the answers are back, and the card stays until one is given or the change is given up. */
export function changeDecision(id: string): void {
  const d = decisions.get(id);
  if (d?.phase !== 'sent' || !d.changeable) return;
  clearTimeout(timers.get(id));
  timers.delete(id);
  write(id, { ...d, phase: 'changing' });
}

/** A choice given up with the window before it could leave: told to the person when they come back. */
export interface UnsentChoice { id: string; title: string; said: string }

const UNSENT_KEY = 'topics.board.unsentChoices';
const unsentListeners = new Set<() => void>();
const readUnsent = (): UnsentChoice[] => {
  try {
    const kept = JSON.parse(globalThis.localStorage?.getItem(UNSENT_KEY) ?? '[]') as unknown;
    return Array.isArray(kept) ? (kept as UnsentChoice[]) : [];
  } catch { return []; }
};
let unsent: readonly UnsentChoice[] = readUnsent();

function keepUnsent(next: readonly UnsentChoice[]): void {
  unsent = next;
  try { globalThis.localStorage?.setItem(UNSENT_KEY, JSON.stringify(next)); } catch { /* a private window */ }
  for (const l of unsentListeners) l();
}

export const forgetUnsent = (id: string): void => keepUnsent(unsent.filter((u) => u.id !== id));

const onUnsent = (l: () => void): (() => void) => { unsentListeners.add(l); return () => { unsentListeners.delete(l); }; };
const unsentNow = (): readonly UnsentChoice[] => unsent;
export const useUnsent = (): readonly UnsentChoice[] => useSyncExternalStore(onUnsent, unsentNow, unsentNow);

/**
 * Every choice still waiting is given up: whoever made it is no longer looking. It is never sent behind their back,
 * and never lost in silence: what was about to leave is written down for when they are back.
 */
export function cancelHeld(): void {
  for (const [id, d] of decisions) {
    if (d.phase === 'held') keepUnsent([...unsent.filter((u) => u.id !== id), { id, title: d.task.text, said: d.said }]);
    if (d.phase === 'held' || d.phase === 'changing') dropDecision(id);
  }
}

/** What a held choice was made on. When the card says something else, the choice is not about it any more. */
const askedOf = (t: BoardTask): string => (t.openQuestions?.length
  // The agent goes on meanwhile and may deliver: the question is the same as long as its row is.
  ? JSON.stringify([t.archived, t.openQuestions.map((q) => q.id)])
  : JSON.stringify([t.status, t.archived, t.reviewPlace, t.deliveryCommit]));

/** The held choices whose card has changed meanwhile, or is gone: given up, and returned to be told. */
export function giveUpChanged(live: ReadonlyMap<string, BoardTask>): string[] {
  const stale = [...decisions].filter(([id, d]) => {
    const now = live.get(id);
    return d.phase === 'held' && (!now || askedOf(now) !== askedOf(d.task));
  }).map(([id]) => id);
  stale.forEach(dropDecision);
  return stale;
}

/** The board's rows, with every decided card still where it was decided, and Review in the order it had then. */
export function withDecisions(tasks: readonly BoardTask[], decided: ReadonlyMap<string, CardDecision>, was: Order): readonly BoardTask[] {
  if (decided.size === 0) return tasks;
  const here = new Set(tasks.map((t) => t.id));
  // One that arrived since waits its turn at the foot.
  const last = [...was.values()].reduce<string | undefined>((min, at) => (min === undefined || at < min ? at : min), undefined);
  const still = (t: BoardTask): BoardTask => {
    const at = t.status === 'review' ? was.get(t.id) ?? last : undefined;
    return at === undefined || at === t.updatedAt ? t : { ...t, updatedAt: at };
  };
  return [
    ...tasks.map((t) => decided.get(t.id)?.task ?? still(t)),
    // Approved and closed: the list no longer has it.
    ...[...decided.values()].map((d) => d.task).filter((t) => !here.has(t.id)),
  ];
}

const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const all = (): ReadonlyMap<string, CardDecision> => decisions;

/** Every decided card: for a list that marks the answered ones. */
export const useDecisions = (): ReadonlyMap<string, CardDecision> => useSyncExternalStore(subscribe, all, all);

export const useDecision = (id: string): CardDecision | undefined => useSyncExternalStore(subscribe, () => decisions.get(id), () => undefined);

/** How many things these cards still ask (`cardTurns`): an answered one keeps its place, not its number. */
export function useStillAsking(tasks: readonly (TurnCard & { id: string })[]): number {
  const count = useCallback(() => tasks.filter((t) => { const p = decisions.get(t.id)?.phase; return !p || p === 'held'; }).reduce((n, t) => n + Math.max(1, cardTurns(t)), 0), [tasks]);
  return useSyncExternalStore(subscribe, count, count);
}

let boards = 0;
if (typeof window !== 'undefined') window.addEventListener?.('pagehide', cancelHeld);

/** The rows a board draws. `onStale`: a card changed under a choice that had not left yet. */
export function useDecidedRows(feed: readonly BoardTask[], onStale: (taskId: string) => void): readonly BoardTask[] {
  const decided = useSyncExternalStore(subscribe, all, all);
  const board = useId();
  useEffect(() => { feeds.set(board, feed); return () => { feeds.delete(board); }; }, [board, feed]);
  // With the last board closed nobody can press «Undo».
  useEffect(() => { boards++; return () => { if (--boards === 0) cancelHeld(); }; }, []);
  useEffect(() => {
    if (![...decided.values()].some((d) => d.phase === 'held')) return;
    giveUpChanged(new Map(feed.map((t) => [t.id, t]))).forEach(onStale);
  }, [feed, decided, onStale]);
  return useMemo(() => withDecisions(feed, decided, order), [feed, decided]);
}

/** @internal Tests only. */
export function __resetDecisions(): void {
  for (const id of [...timers.keys()]) clearTimeout(timers.get(id));
  timers.clear();
  decisions = new Map();
  setAnsweredCards(null);
  unsent = [];
}
/** @internal Tests only. */
export const __decisions = all;
/** @internal Tests only. */
export const __unsent = unsentNow;
