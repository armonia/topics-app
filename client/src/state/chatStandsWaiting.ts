/**
 * DOES A CHAT WAIT FOR SOMETHING, and in which words: the reading of the line
 * over its field (`chatSaid`), for the row, the tile and the tab of every chat.
 * The first answer is cheap, a row asks it at each change; the words are read
 * only by the row that says them.
 */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { CloseState } from '../../../shared/close-state';
import { useOwnerName } from '../hooks/useOwnerName';
import { useLocale, useT } from '../hooks/useT';
import type { BoardTask } from '../lib/board';
import { useBoardTasks } from '../lib/boardTasksStore';
import { isAwaitedCard } from '../lib/taskCardState';
import { runsCommand } from './backgroundWork';
import { saidOf, saidWords, type Said } from './chatSaid';
import { TOPIC_SUBJECT_PREFIX } from '../../../shared/attention';
import { useAgentActionStore } from './agentActions';
import { useAttentionStore } from './attention';
import { askOfOwner } from './asksByName';
import { standingOf } from './chatStanding';
import { useChatWaits, useWorkPulse } from './chatWaits';
import { useAgentsAtWork, useChildrenOf } from './childWork';
import { useCloseState, useCloseStates } from './closeStates';
import { useSignalsStore, useTopicBackgroundTasks, useTopicInProgress, useTopicLoading } from './signals';

const openers = new WeakMap<readonly BoardTask[], ReadonlyMap<string, readonly string[]>>();
/** The cards still going by the chat that opened them, read once for each list of the board and not once for each row. */
function goingByOpener(tasks: readonly BoardTask[]): ReadonlyMap<string, readonly string[]> {
  const known = openers.get(tasks);
  if (known) return known;
  const ids = new Map<string, string[]>();
  for (const t of tasks) if (t.openerTopicId && isAwaitedCard(t)) ids.set(t.openerTopicId, [...(ids.get(t.openerTopicId) ?? []), t.id]);
  openers.set(tasks, ids);
  return ids;
}

/** Does a card this chat opened still go on, and is it one it waits for? One it left to the board is not. */
export function awaitsCard(tasks: readonly BoardTask[], topicId: string, state: CloseState | undefined): boolean {
  return !!goingByOpener(tasks).get(topicId)?.some((id) => !state?.handedCards?.includes(id));
}

export interface StandingFacts {
  turnOpen: boolean;
  /** The attention state says it is at work. */
  inProgress: boolean;
  tasks: readonly { kind: string; recurring?: boolean }[];
  agents: number;
  state: CloseState | undefined;
  /** A card it opened is still going. */
  sent: boolean;
  /** What it waits for is the person of this app (`askOfOwner`). */
  asksOwner?: boolean;
}

/** Its turn is closed, no command of its own runs, and it goes on once something ends that is not the person's. */
export function standsWaiting({ turnOpen, inProgress, tasks, agents, state, sent, asksOwner = false }: StandingFacts): boolean {
  if (turnOpen || runsCommand(tasks)) return false;
  const busy = tasks.length + agents > 0;
  // At work with nothing known of it: a turn that starts here, not a wait.
  if (inProgress && !busy) return false;
  if (busy || sent) return true;
  const standing = standingOf(state, false);
  return standing?.kind === 'onItsOwn' || (!asksOwner && standing?.kind === 'needsYou' && standing.waits.every((w) => w.kind === 'person'));
}

export function useStandsWaiting(topicId: string | undefined): boolean {
  const id = topicId ?? '';
  const turnOpen = useTopicLoading(topicId);
  const inProgress = useTopicInProgress(topicId);
  const tasks = useTopicBackgroundTasks(topicId);
  const agents = useAgentsAtWork(topicId);
  const state = useCloseState(id);
  const sent = awaitsCard(useBoardTasks(), id, state);
  const asksOwner = askOfOwner(state, useOwnerName()) !== null;
  return !!topicId && standsWaiting({ turnOpen, inProgress, tasks, agents, state, sent, asksOwner });
}

/** What the chat waits for from the person of this app, or null (`askOfOwner`). */
export const useAskOfOwner = (topicId: string | undefined): string | null => askOfOwner(useCloseState(topicId ?? ''), useOwnerName());

/** The chats whose open turn is parked on the person, as one string: nobody redraws until one comes or goes. */
function useParkedOnPerson(): string {
  const asked = useAttentionStore((s) => [...s.rows.values()].flatMap((r) => (r.state === 'needs-you' && r.subject.startsWith(TOPIC_SUBJECT_PREFIX) ? [r.subject.slice(TOPIC_SUBJECT_PREFIX.length)] : [])).join(' '));
  const waits = useAgentActionStore((s) => [...s.actions].flatMap(([id, entry]) => (entry.action === 'wait' ? [id] : [])).join(' '));
  const { live, hydrated } = useSignalsStore(useShallow((s) => ({ live: s.liveStreamTopics, hydrated: s.hydratedStreamTopics })));
  return [asked, waits.split(' ').filter((id) => live.has(id) || hydrated.has(id)).join(' ')].filter(Boolean).join(' ');
}

/** The chats whose open turn is parked on the person: they ask, and do not work. */
export function useParkedChats(): ReadonlySet<string> {
  const ids = useParkedOnPerson();
  return useMemo(() => new Set(ids ? ids.split(' ') : []), [ids]);
}

/** The chats that wait for the person of this app: the same set until one comes or goes. */
export function useChatsAskingOwner(): ReadonlySet<string> {
  const states = useCloseStates();
  const owner = useOwnerName();
  const parked = useParkedOnPerson();
  const ids = useMemo(() => [...Object.keys(states).filter((id) => askOfOwner(states[id], owner) !== null), parked].filter(Boolean).sort().join(' '), [states, owner, parked]);
  return useMemo(() => new Set(ids ? ids.split(' ') : []), [ids]);
}

/** What it waits for, in the words of the line over its field. */
export function useWaitWords(topicId: string, sessionKey: string | undefined): string | null {
  const tr = useT();
  const locale = useLocale();
  const state = useCloseState(topicId);
  const owner = useOwnerName();
  const others = useChatWaits(topicId, sessionKey);
  const { resuming } = useWorkPulse(topicId);
  const atWork = useAgentsAtWork(topicId);
  const children = useChildrenOf(topicId);
  return useMemo(() => {
    const said: Said | null = saidOf(tr, locale, state, owner, { agents: atWork, atWork, commands: 0, questions: 0, agentNames: children.map((c) => c.name), own: [], resuming }, others);
    return said && said.fact === 'waiting' ? saidWords(said, tr, locale) : null;
  }, [tr, locale, state, owner, atWork, children, resuming, others]);
}
