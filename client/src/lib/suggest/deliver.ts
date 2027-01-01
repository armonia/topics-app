/**
 * Handing the corrections to a chat, through the window's one chat sender (the
 * same that answers open questions): the agent is woken by an ordinary message.
 */
import type { Topic } from '@/types';
import { pickMissionSession } from '../missionTarget';
import { windowChatSender } from '../openQuestionAnswer';

export interface DeliveryTarget {
  /** The chat the text was read in. */
  sessionKey?: string;
  /** A file: the most recently used chat of its project gets it. */
  projectPath?: string;
}

/**
 * `null`: there is no chat to send to. Otherwise the chat it went to, and `sent`,
 * which may settle only at the end of the agent's turn.
 */
export function deliver(target: DeliveryTarget, message: string, topics: Record<string, Topic>): { topicId?: string; sent: Promise<boolean> } | null {
  const send = windowChatSender();
  if (!send) return null;
  if (target.sessionKey) return { sent: send(target.sessionKey, message) };
  if (!target.projectPath) return null;
  const id = pickMissionSession({ projectPath: target.projectPath, topics, panes: [], groups: [], focusedGroupId: null });
  const topic = id ? topics[id] : undefined;
  if (!topic) return null;
  return { topicId: topic.id, sent: send(topic.sessionKey, message) };
}
