/** The close verdict of the chats and the hand-over of their waits (CHAT-CLOSE-02). */
import type { CloseState } from '../../../shared/close-state';
import { request } from './apiBase';

export const closeStateApi = {
  /** The close verdict of every open chat; a chat that is not in it has none. */
  async listAll(): Promise<{ states: Record<string, CloseState> }> {
    return request('/close-states');
  },
  /** Moves every wait of the chat to another one; the id is what undoes it. */
  async handoff(topicId: string, toTopicId: string): Promise<{ handoffId: string }> {
    return request(`/topics/${topicId}/close-handoff`, { method: 'POST', body: JSON.stringify({ toTopicId }) });
  },
  /** `missed`: waits that could not be brought back. */
  async undoHandoff(topicId: string, handoffId: string): Promise<{ restored: number; missed: number }> {
    return request(`/topics/${topicId}/close-handoff/${handoffId}`, { method: 'DELETE' });
  },
};
