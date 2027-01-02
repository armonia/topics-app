/**
 * The closed chats the person asked to open, until the server has reopened them
 * (ARCHIVE-BOOT-01).
 *
 * An archived chat has no tab: the windows close it. But a tab the person has just
 * opened is archived too until the server answers, and stays so when the server is
 * restarting. What is noted here keeps its tab and says what happened; it is let go
 * once the chat is seen live, or its tab is closed.
 */
import { useSyncExternalStore } from 'react';
import type { Topic } from '../types';

/** What one attempt found: `gone` is a chat the server does not have. */
type Attempt = () => Promise<'reopened' | 'failed' | 'gone'>;
interface Reopening { phase: 'going' | 'failed' | 'done'; retry: () => void }

const asked = new Map<string, Reopening>();
const listeners = new Set<() => void>();
const emit = () => { for (const fn of [...listeners]) fn(); };

/** Reopens a chat the person asked for; `onFail` is told how to try again. */
export function startReopening(id: string, attempt: Attempt, onFail: (retry: () => void) => void): void {
  const run = async () => {
    const mine: Reopening = { phase: 'going', retry: () => { if (asked.get(id) === mine) void run(); } };
    asked.set(id, mine);
    emit();
    const found = await attempt();
    // Closed in the meantime, or asked again: this answer is nobody's.
    if (asked.get(id) !== mine) return;
    if (found === 'gone') asked.delete(id);
    else asked.set(id, Object.assign(mine, { phase: found === 'failed' ? 'failed' : 'done' }));
    emit();
    if (found === 'failed') onFail(mine.retry);
  };
  void run();
}

/** The person asked for this chat, and the windows have not placed it yet. */
export const askedToOpen = (id: string): boolean => asked.has(id);

/** Archived, and its tab stays: its reopening travels or failed, or it is the coordinator, archived by design. */
export function keepsItsTab(topic: Pick<Topic, 'id' | 'isGlobalOrchestrator'>): boolean {
  const mine = asked.get(topic.id);
  return !!mine && (mine.phase !== 'done' || !!topic.isGlobalOrchestrator);
}

/** After a window placed its tabs: what is live is settled, and what lost its tab is closed. */
export function settleReopened(topics: Record<string, Topic>, before: readonly string[], now: readonly string[]): void {
  for (const [id, { phase }] of [...asked]) {
    const live = !!topics[id] && !topics[id].archived && phase !== 'going';
    if (live || (before.includes(id) && !now.includes(id))) asked.delete(id);
  }
}

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

/** Where the reopening of this chat stands, for the body of a tab that has no chat to draw. */
export function useReopening(id: string | undefined): { phase: Reopening['phase'] | undefined; retry: () => void } {
  const read = () => (id ? asked.get(id)?.phase : undefined);
  const phase = useSyncExternalStore(subscribe, read, read);
  return { phase, retry: () => { if (id) asked.get(id)?.retry(); } };
}

/** @knipignore Tests only. */
export function __resetReopened(): void { asked.clear(); }
