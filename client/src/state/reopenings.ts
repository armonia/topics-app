/**
 * The closed chats the person asked to open, until the server has reopened them
 * (ARCHIVE-BOOT-01).
 *
 * An archived chat has no tab: the windows close it. But a tab the person has just
 * opened is archived too until the server answers, and stays so when the server is
 * restarting. What is noted here keeps its tab and says what happened; it is let go
 * once the chat is seen live, or its tab is closed: a mark left behind would hold a tab
 * the person has closed when another device sends it back.
 */
import { useSyncExternalStore } from 'react';
import type { Topic } from '../types';
import { createPaneId } from './pane/adapters/paneConfig';

/** What one attempt found: `gone` is a chat the server does not have. */
type Attempt = () => Promise<{ found: 'reopened' | 'gone' } | Failure>;
/** `reason`: what the server said, when it answered and refused. */
interface Failure { found: 'failed'; reason?: string }
interface Reopening { phase: 'going' | 'failed' | 'done'; reason?: string; retry: () => void }

const asked = new Map<string, Reopening>();
const listeners = new Set<() => void>();
const emit = () => { for (const fn of [...listeners]) fn(); };

/** Closed while their reopening travelled: what to do once it has landed. */
const closedOnTheWay = new Map<string, { mine: Reopening; then: () => void }>();
/** Closed by the person before they were seen open, until asked for again: an answer that comes later opens no tab. */
const putAway = new Set<string>();

/** Reopens a chat the person asked for. */
export function startReopening(id: string, attempt: Attempt): void {
  const run = async () => {
    const mine: Reopening = { phase: 'going', retry: () => { if (asked.get(id) === mine) void run(); } };
    asked.set(id, mine);
    closedOnTheWay.delete(id);
    putAway.delete(id);
    emit();
    const outcome = await attempt();
    const closed = closedOnTheWay.get(id);
    if (closed?.mine === mine) {
      closedOnTheWay.delete(id);
      closed.then();
    }
    // Closed in the meantime, or asked again: this answer is nobody's.
    if (asked.get(id) !== mine) return;
    if (outcome.found === 'gone') asked.delete(id);
    else if (outcome.found === 'failed') Object.assign(mine, { phase: 'failed', reason: outcome.reason });
    else mine.phase = 'done';
    emit();
  };
  void run();
}

/** The server says this chat is open, whoever opened it: an attempt still out, or failed, has nothing left to say. */
export function reopenedOnServer(id: string): void {
  if (!asked.has(id) || asked.get(id)!.phase === 'done') return;
  asked.set(id, { phase: 'done', retry: () => {} });
  emit();
}

/** The person closed its tab. True when its reopening still travels, and `then` waits for it to land. */
export function forgetReopening(id: string, then?: () => void): boolean {
  const mine = asked.get(id);
  if (!mine) return false;
  asked.delete(id);
  putAway.add(id);
  const waits = !!then && mine.phase === 'going';
  if (waits) closedOnTheWay.set(id, { mine, then });
  emit();
  return waits;
}

/** The person asked for this chat, and the windows have not placed it yet. */
export const askedToOpen = (id: string): boolean => asked.has(id);

/** The person closed it while it was being reopened: live now, it is not a chat that just arrived. */
export const wasPutAway = (id: string): boolean => putAway.has(id);

/** Archived, and its tab stays: its reopening travels or failed, or it is the coordinator, archived by design. */
export function keepsItsTab(topic: Pick<Topic, 'id' | 'isGlobalOrchestrator'>): boolean {
  const mine = asked.get(topic.id);
  return !!mine && (mine.phase !== 'done' || !!topic.isGlobalOrchestrator);
}

/** After a window placed its tabs: what is live is settled, and what lost its tab is closed. */
export function settleReopened(topics: Record<string, Topic>, before: readonly string[], now: readonly string[]): void {
  const closed = new Set(before.filter((pane) => !now.includes(pane)));
  for (const [id, { phase }] of [...asked]) {
    const topic = topics[id];
    const live = !!topic && !topic.archived && phase !== 'going';
    // Its own tab, or the tab of the project it is in.
    if (live || closed.has(id) || (topic?.projectPath && closed.has(createPaneId('project', topic.projectPath)))) {
      asked.delete(id);
      emit();
    }
  }
}

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

/** Where the reopening of this chat stands. */
export function useReopening(id: string | undefined): { phase: Reopening['phase'] | undefined; reason: string | undefined; retry: () => void } {
  const read = () => (id ? asked.get(id)?.phase : undefined);
  const phase = useSyncExternalStore(subscribe, read, read);
  return { phase, reason: phase && asked.get(id!)?.reason, retry: () => { if (id) asked.get(id)?.retry(); } };
}

/** @knipignore Tests only. */
export function __resetReopened(): void { asked.clear(); closedOnTheWay.clear(); putAway.clear(); }
