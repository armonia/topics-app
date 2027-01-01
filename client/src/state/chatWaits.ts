/**
 * WHAT RUNS IN THE BACKGROUND OF A CHAT, one row for each thing waited for
 * (CHAT-WORK-01): the attention state's tasks but the commands and the
 * sub-agents, which are rows of their own, and the cards this chat sent out.
 * Three waits on one pull request are one row, with the oldest start.
 */
import { useMemo } from 'react';
import type { AttentionTask } from '../../../shared/attention';
import { useT } from '../hooks/useT';
import { useBoardTasks } from '../lib/boardTasksStore';
import { openCardsOf, taskCardPhase } from '../lib/taskCardState';
import { useChatCardIds } from './chatCards';
import { useCloseState } from './closeStates';
import { useTopicBackgroundDetail, useTopicBackgroundTasks } from './signals';
import { useSharedNow } from './useSharedNow';
import { deriveWorkLongevity } from './workLongevity';

export interface ChatWait { key: string; kind: string; label: string; count: number; since?: number }

const OWN_ROWS = new Set(['wake', 'command', 'subagent']);

export function groupWaits(tasks: readonly Pick<AttentionTask, 'kind' | 'label' | 'startedAt'>[]): ChatWait[] {
  const out = new Map<string, ChatWait>();
  for (const t of tasks) {
    if (OWN_ROWS.has(t.kind)) continue;
    const label = t.label.trim();
    const at = Date.parse(t.startedAt);
    const since = Number.isFinite(at) ? at : undefined;
    const seen = out.get(label);
    if (!seen) out.set(label, { key: label, kind: t.kind, label, count: 1, ...(since === undefined ? {} : { since }) });
    else { seen.count++; if (since !== undefined) seen.since = Math.min(seen.since ?? since, since); }
  }
  return [...out.values()];
}

export function useChatWaits(topicId: string, sessionKey: string | undefined): readonly ChatWait[] {
  const tr = useT();
  const tasks = useTopicBackgroundTasks(topicId);
  const board = useBoardTasks();
  const sent = useChatCardIds(sessionKey);
  // What it left to the board is no wait of its: the server says which (`CloseState`).
  const handed = useCloseState(topicId)?.handedCards;
  return useMemo(() => groupWaits([
    ...tasks,
    ...openCardsOf(board, topicId, sent).filter((c) => !handed?.includes(c.id)).map((c) => ({ kind: 'card', label: `${c.text} (${tr(`chat.taskCard.phase.${taskCardPhase(c)}`)})`, startedAt: c.inProgressAt ?? c.updatedAt })),
  ]), [tasks, board, topicId, sent, handed, tr]);
}

/** Two things only the CLI knows of the work it left running: a report is waking it right now, or nothing has been heard for long (ms). */
export interface WorkPulse { resuming: boolean; silentMs: number }

export function useWorkPulse(topicId: string): WorkPulse {
  const tasks = useTopicBackgroundTasks(topicId);
  const detail = useTopicBackgroundDetail(topicId);
  const now = useSharedNow();
  const named = tasks.some((t) => !OWN_ROWS.has(t.kind));
  const last = named && detail && detail.lastSignalAt > 0 ? detail.lastSignalAt : undefined;
  const { isStale, elapsedMs } = deriveWorkLongevity(last, now);
  return { resuming: tasks.length > 0 && !named && tasks.some((t) => t.kind === 'wake'), silentMs: isStale ? elapsedMs : 0 };
}
