/**
 * "Archive the chat", under the final answer that says the chat can be closed
 * (card 36b16d40). The verdict is `isCloseReady` (shared/close-ready.ts) on the
 * last assistant message with words; the button stays away while a turn is
 * open or work is still running in the background, and the click goes through
 * the same archive the context menu uses (`topic-archive-requested`, handled
 * in usePanelLifecycle, with an Undo toast).
 */
import { memo } from 'react';
import { Archive } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useTopicBackgroundTasks, useTopicLoading } from '../../state/signals';

export const CloseChatButton = memo(function CloseChatButton({ topicId, ready, isMobile }: { topicId: string; ready: boolean; isMobile: boolean }) {
  const tr = useT();
  const tasks = useTopicBackgroundTasks(topicId);
  const turnOpen = useTopicLoading(topicId);
  if (!ready || turnOpen || tasks.length > 0) return null;
  return (
    <div className={`chat-measure pb-2 ${isMobile ? 'px-2' : 'px-4'}`}>
      <button
        type="button"
        data-testid="close-chat-button"
        onClick={() => window.dispatchEvent(new CustomEvent('topic-archive-requested', { detail: { topicId } }))}
        className="inline-flex items-center gap-1.5 rounded-md border border-app-border px-2.5 py-1 text-mini text-app-text-secondary hover:bg-app-hover"
      >
        <Archive size={13} aria-hidden="true" />
        {tr('chat.closeChat')}
      </button>
    </div>
  );
});
