/**
 * WHAT WAS JUST DECIDED ON THE BOARD, card by card, until the board has caught up.
 *
 * Two rules live here. A card just answered keeps its place for a few seconds: were it to leave at once, the button of
 * the next card would slide under the finger and the second tap would answer the wrong question. And what cannot be
 * undone leaves only after `HOLD_MS`, with an «Undo» on the card.
 *
 * A held choice is this window's memory and its timer: another page of Topics does not stop it. The page hidden,
 * closed or reloaded inside those seconds does (`leavePage`): an answer that can be undone leaves at once, one that
 * cannot never leaves by itself, and is asked again when the person is back.
 */
import { setAnsweredCards } from '../lib/boardTasksStore';
import { keepAlive } from '../lib/shell/net';
import { useCallback, useEffect, useId, useMemo, useSyncExternalStore } from 'react';
import { cardTurns, type TurnCard } from '../../../shared/person-turns';
import type { BoardTask } from '../lib/board';

/** The pause before a held choice leaves: one, wherever it is given (cards, «For you»). */
export const HOLD_MS = 8_000;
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
  /** Once it has left it cannot be undone: while held it counts down as «Leaves in», with «Stop». */
  commits?: boolean;
  /** The card's height when it was decided: it keeps it, so what is under it does not move. */
  height?: number;
}

export interface NewDecision extends Pick<CardDecision, 'task' | 'question' | 'said' | 'next' | 'words' | 'changeable' | 'height'> {
  /** It waits `HOLD_MS`, with «Undo», before it leaves. */
  hold: boolean;
  /** Once it has left it cannot be undone (irreversible, money, public, people, merges, sends): it never leaves unseen. */
  commits: boolean;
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
/** What a held choice would send, and whether it commits the person. */
const waiting = new Map<string, Pick<NewDecision, 'send' | 'commits'>>();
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
  waiting.delete(id);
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

export function decide({ hold, commits, send, ...said }: NewDecision): void {
  const id = said.task.id;
  if (['held', 'sending'].includes(decisions.get(id)?.phase ?? '')) return;
  // Answered again: the choice that never left is history.
  if (unsent.some((u) => u.id === id)) forgetUnsent(id);
  const d: CardDecision = { ...said, commits, phase: 'held', until: Date.now() + HOLD_MS };
  if (!hold) { void leave(id, d, send); return; }
  write(id, d);
  waiting.set(id, { send, commits });
  later(id, HOLD_MS, () => {
    // A timer that slept with the machine: nobody is looking, and nothing is lost in silence.
    if (Date.now() > d.until + SLEPT_MS) giveUp(id, d);
    else { waiting.delete(id); void leave(id, d, send); }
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

/** Where, among these answers, stands the one chosen on this card that never left; -1: none. */
export function useUnsentAt(taskId: string, labels: readonly { label: string }[]): number {
  const lost = useUnsent().find((u) => u.id === taskId);
  return lost ? labels.findIndex((answer) => answer.label === lost.said) : -1;
}

/** A held choice that will not leave by itself: written down, to be asked again. */
function giveUp(id: string, d: CardDecision): void {
  keepUnsent([...unsent.filter((u) => u.id !== id), { id, title: d.task.text, said: d.said }]);
  dropDecision(id);
}

/**
 * The page is hidden, closed or reloaded with choices still waiting. One that can be undone leaves now, once, in a
 * request that outlives the page; one that cannot is never sent behind the person's back. Both events of a phone
 * land here: the second finds nothing left to do.
 */
export function leavePage(): void {
  for (const id of [...decisions.keys()]) leaveCard(id);
}

/** The same for one card, when the surface that took its choice closes (the drawer). */
export function leaveCard(id: string): void {
  const d = decisions.get(id);
  if (d?.phase === 'changing') { dropDecision(id); return; }
  if (d?.phase !== 'held') return;
  const held = waiting.get(id);
  if (!held || held.commits) { giveUp(id, d); return; }
  clearTimeout(timers.get(id));
  timers.delete(id);
  waiting.delete(id);
  void keepAlive(() => leave(id, d, held.send));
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

if (typeof window !== 'undefined') window.addEventListener?.('pagehide', leavePage);
if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'hidden') leavePage(); });

/** The rows a board draws. `onStale`: a card changed under a choice that had not left yet. */
export function useDecidedRows(feed: readonly BoardTask[], onStale: (taskId: string) => void): readonly BoardTask[] {
  const decided = useSyncExternalStore(subscribe, all, all);
  const board = useId();
  useEffect(() => { feeds.set(board, feed); return () => { feeds.delete(board); }; }, [board, feed]);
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
  waiting.clear();
  decisions = new Map();
  setAnsweredCards(null);
  unsent = [];
}
/** @internal Tests only. */
export const __decisions = all;
/** @internal Tests only. */
export const __unsent = unsentNow;
