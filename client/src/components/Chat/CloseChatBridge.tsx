import { useEffect, useRef } from 'react';
import type { CloseHandoffOffer } from '../../../../shared/close-state';
import { useRefMirror } from '../../hooks/useRefMirror';
import { useT } from '../../hooks/useT';
import { closeStateApi } from '../../lib/api';
import { closeWithHandoff } from '../../lib/closeWithHandoff';
import { useToast } from '../Shared/Toast';
import type { ArchiveRequest } from './closeWaits';

/**
 * Handles `topic-archive-requested`. It lives inside `<ToastProvider>` (App
 * renders the provider, so a hook in App would get the no-op toast): the
 * context menu's archive, then an Undo toast. With `handoffTo` the waits move
 * first, and the Undo brings back both.
 */
export function CloseChatBridge({ archiveTopic, topics }: {
  archiveTopic: (topicId: string, archive: boolean) => Promise<boolean>;
  topics: Record<string, { isGlobalOrchestrator?: boolean } | undefined>;
}) {
  const tr = useT();
  const toast = useToast();
  const topicsRef = useRefMirror(topics);
  // A second click while the first hand-off is on its way would be refused, and say so for nothing.
  const handingOff = useRef(new Set<string>());
  useEffect(() => {
    // The archive also closed the tab, and a loose chat has its sidebar row only while its tab is open.
    const reopen = async (id: string) => {
      const ok = await archiveTopic(id, false);
      if (ok) window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: id, mode: 'permanent' } }));
      return ok;
    };
    const archiveWithHandoff = async (id: string, to: CloseHandoffOffer) => {
      if (handingOff.current.has(id)) return;
      handingOff.current.add(id);
      const outcome = await closeWithHandoff(id, to.topicId, {
        handoff: closeStateApi.handoff,
        undoHandoff: closeStateApi.undoHandoff,
        archive: (topicId, archived) => (archived ? archiveTopic(topicId, true) : reopen(topicId)),
      }).finally(() => handingOff.current.delete(id));
      const name = to.name;
      if (outcome.kind === 'handoff-failed') return toast.error(tr('chat.closeHandoffFailed', { name }));
      if (outcome.kind === 'archive-failed') {
        return toast.error(outcome.handoffLeft ? tr('chat.closeArchiveFailedLeft', { name }) : tr('chat.closeArchiveFailed'));
      }
      toast.success(tr('chat.closeHandoffDone', { name }), 8000, {
        label: tr('sidebar.undoPending'),
        onClick: () => {
          void outcome.undo().then((undone) => {
            if (undone === 'reopen-failed') toast.error(tr('chat.closeUndoFailed', { name }));
            if (undone === 'handoff-left') toast.error(tr('chat.closeUndoLeft', { name }));
          });
        },
      });
    };
    const onRequested = (e: Event) => {
      const { topicId: id, handoffTo } = (e as CustomEvent<Partial<ArchiveRequest> | undefined>).detail ?? {};
      const t = id ? topicsRef.current[id] : undefined;
      if (!id || !t || t.isGlobalOrchestrator) return;
      if (handoffTo) {
        void archiveWithHandoff(id, handoffTo);
        return;
      }
      void archiveTopic(id, true).then((ok) => {
        if (ok) toast.info(tr('chat.closeChatDone'), 8000, { label: tr('sidebar.undoPending'), onClick: () => { void reopen(id); } });
      });
    };
    window.addEventListener('topic-archive-requested', onRequested);
    return () => window.removeEventListener('topic-archive-requested', onRequested);
  }, [archiveTopic, toast, tr, topicsRef]);
  return null;
}
