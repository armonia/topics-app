import { useMemo } from 'react';
import type { ClaudeSessionState } from '../types';
import { topicsOfPanes, useNeedTopics } from '../state/topicNeeds';
import { useLitAttentionRows } from '../state/attention';
import { ACTIVE_CLAUDE_PHASES, attentionTierForPhase, useSignalsStore } from '../state/signals';

/**
 * The closed chats this window must know by name whatever is on screen
 * (ARCHIVE-BOOT-01): the tabs that are open, so one closed elsewhere closes here
 * too, and the sessions that are lit or at work, which count for their project and
 * not for the Dock only if their chat says it is closed. It draws nothing, and is a
 * component so that a lit chat wakes this and not `App`.
 */
export function TopicNeeds({ openPanels, projectOpenPanes, claudeSessions }: {
  openPanels: readonly string[];
  projectOpenPanes: Readonly<Record<string, readonly string[]>>;
  claudeSessions: ReadonlyMap<string, ClaudeSessionState>;
}) {
  const lit = useLitAttentionRows();
  const streaming = useSignalsStore((s) => s.hydratedStreamTopics);
  const working = useMemo(() => [...claudeSessions].flatMap(([key, st]) => (
    key.startsWith('topic:') && (ACTIVE_CLAUDE_PHASES.has(st.phase) || attentionTierForPhase(st.phase)) ? [key] : []
  )), [claudeSessions]);
  const litChats = useMemo(() => [...lit.keys()].flatMap((s) => (s.startsWith('topic:') ? [s.slice('topic:'.length)] : [])), [lit]);
  useNeedTopics([...topicsOfPanes([...openPanels, ...Object.values(projectOpenPanes).flat()]), ...streaming, ...working, ...litChats]);
  return null;
}
