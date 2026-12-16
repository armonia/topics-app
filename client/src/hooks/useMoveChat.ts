import { useCallback } from 'react';
import { useToast } from '../components/Shared/Toast';
import { moveChatRequest, movedSentence, type ChatDestination } from '../lib/chatMove';
import { familyLabelForPath } from '../lib/boardProjectsStore';
import type { Topic } from '../types';

/**
 * The move gesture with its notice: the move, then the undo button in the same
 * place, which sends back the undo the server answered. A refusal is said in
 * the notice too (CHAT-MOVE-02). The sidebar redraws from the server's
 * `topic:updated`, not from here.
 */
export function useMoveChat(): (topic: Pick<Topic, 'id' | 'name'>, to: ChatDestination, parentName?: string | null) => Promise<boolean> {
  const toast = useToast();
  return useCallback(async (topic, to, parentName = null) => {
    try {
      const res = await moveChatRequest(topic.id, to);
      if (!res.changed) {
        toast.info(`«${topic.name}» è già lì`);
        return true;
      }
      const projectName = to.projectPath ? familyLabelForPath(to.projectPath) : null;
      // Moved into a project: it opens there, where the person sent it.
      const landed = res.topic.projectPath;
      if (to.projectPath && landed) window.dispatchEvent(new CustomEvent('topics:open-moved-chat', { detail: { topicId: topic.id, projectPath: landed } }));
      toast.success(movedSentence(topic.name, to, parentName, projectName), 8000, {
        label: 'Annulla',
        onClick: () => {
          void moveChatRequest(topic.id, res.undo)
            .then(() => toast.info(`«${topic.name}» è tornata dov'era`))
            .catch((err: unknown) => toast.error(`Non riesco ad annullare: ${err instanceof Error ? err.message : String(err)}`));
        },
      });
      return true;
    } catch (err) {
      toast.error(`Non riesco a spostare «${topic.name}»: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }, [toast]);
}
