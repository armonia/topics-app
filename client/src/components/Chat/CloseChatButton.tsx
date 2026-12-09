/**
 * "Archive the chat", under the final answer that says the chat can be closed
 * (card 36b16d40). The verdict is `isCloseReady` (shared/close-ready.ts) on the
 * last assistant message with words; the button stays away while a turn is
 * open or work is still running in the background, and the click goes through
 * the same archive the context menu uses (`topic-archive-requested`, handled
 * in usePanelLifecycle, with an Undo toast).
 */
import { memo, useEffect } from 'react';
import { useRefMirror } from '../../hooks/useRefMirror';
import { Archive } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';
import { useToast } from '../Shared/Toast';
import { useTopicBackgroundTasks, useTopicLoading } from '../../state/signals';

export const CloseChatButton = memo(function CloseChatButton({ topicId, ready, isMobile }: { topicId: string; ready: boolean; isMobile: boolean }) {
  const tr = useT();
  const tasks = useTopicBackgroundTasks(topicId);
  const turnOpen = useTopicLoading(topicId);
  if (!ready || turnOpen || tasks.length > 0) return null;
  return (
    <div data-testid="close-chat-button" className={`chat-measure pb-2 ${isMobile ? 'px-2' : 'px-4'}`}>
      <Button
        variant="outline"
        size="compact"
        icon={Archive}
        onClick={() => window.dispatchEvent(new CustomEvent('topic-archive-requested', { detail: { topicId } }))}
      >
        {tr('chat.closeChat')}
      </Button>
    </div>
  );
});

/**
 * Handles `topic-archive-requested`. It lives inside `<ToastProvider>` (App
 * renders the provider, so a hook in App would get the no-op toast): the
 * context menu's archive, then an Undo toast.
 */
export function CloseChatBridge({ archiveTopic, topics }: {
  archiveTopic: (topicId: string, archive: boolean) => Promise<boolean>;
  topics: Record<string, { isGlobalOrchestrator?: boolean } | undefined>;
}) {
  const tr = useT();
  const toast = useToast();
  const topicsRef = useRefMirror(topics);
  useEffect(() => {
    const onRequested = (e: Event) => {
      const id = (e as CustomEvent<{ topicId?: string }>).detail?.topicId;
      const t = id ? topicsRef.current[id] : undefined;
      if (!id || !t || t.isGlobalOrchestrator) return;
      void archiveTopic(id, true).then((ok) => {
        if (ok) toast.info(tr('chat.closeChatDone'), 8000, { label: tr('sidebar.undoPending'), onClick: () => { void archiveTopic(id, false); } });
      });
    };
    window.addEventListener('topic-archive-requested', onRequested);
    return () => window.removeEventListener('topic-archive-requested', onRequested);
  }, [archiveTopic, toast, tr, topicsRef]);
  return null;
}
