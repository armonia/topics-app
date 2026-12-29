import { useAgentsAtWorkBreakdown, agentsAtWorkText } from '../../state/childWork';
import { type AgentsAtWork } from '../../../../shared/live-work';
import { type WaitingOn } from '../../state/backgroundWork';
import { useT } from '../../hooks/useT';
import { useSessionActivity, useTopicWaitingOn } from '../../state/signals';

export interface WaitingWords { on: WaitingOn; text: string; agents: number }

/** What a chat whose turn is closed waits for, in words; null when a turn is open or nothing runs. */
export function useWaitingWords(topicId: string): WaitingWords | null {
  const tr = useT();
  const working = !!useSessionActivity(topicId)?.working;
  const agents = useAgentsAtWorkBreakdown(topicId);
  const on = useTopicWaitingOn(topicId) ?? (agents.atWork > 0 ? 'subagent' : null);
  return on === null || working ? null : { on, text: waitingText(tr, on, agents), agents: agents.atWork };
}

export const waitingText = (tr: ReturnType<typeof useT>, on: WaitingOn, agents: AgentsAtWork) => (on === 'subagent' && agents.atWork > 0 ? agentsAtWorkText(tr, agents) : tr(`topic.waitLine.${on}`));
