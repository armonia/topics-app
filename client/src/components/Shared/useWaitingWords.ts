import { useAgentsAtWorkBreakdown, agentsAtWorkText } from '../../state/childWork';
import { type AgentsAtWork } from '../../../../shared/live-work';
import { waitingOnOf, type WaitingOn } from '../../state/backgroundWork';
import { useT } from '../../hooks/useT';
import { useSessionActivity, useTerminalBackgroundTasks, useTopicWaitingOn } from '../../state/signals';

export interface WaitingWords {
  on: WaitingOn;
  text: string;
  agents: number;
  /** The count, when the work goes through direct children: words that name the child do not say how many. */
  via?: string;
}

/** What a chat whose turn is closed waits for, in words; null when a turn is open or nothing runs. */
export function useWaitingWords(topicId: string): WaitingWords | null {
  const tr = useT();
  const working = !!useSessionActivity(topicId)?.working;
  const agents = useAgentsAtWorkBreakdown(topicId);
  const on = useTopicWaitingOn(topicId) ?? (agents.atWork > 0 ? 'subagent' : null);
  const via = on === 'subagent' && agents.viaChildren > 0 ? agentsAtWorkText(tr, agents) : undefined;
  return on === null || working ? null : { on, text: waitingText(tr, on, agents), agents: agents.atWork, via };
}

const waitingText = (tr: ReturnType<typeof useT>, on: WaitingOn, agents: AgentsAtWork) => (on === 'subagent' && agents.atWork > 0 ? agentsAtWorkText(tr, agents) : tr(`topic.waitLine.${on}`));

/** The same of a terminal, from the work it left running. */
export function useTerminalWaitingWords(sessionId: string): WaitingWords | null {
  const tr = useT();
  const tasks = useTerminalBackgroundTasks(sessionId);
  const on = tasks.length > 0 ? waitingOnOf(tasks) : null;
  return on && { on, text: tr(`topic.waitLine.${on}`), agents: 0 };
}
