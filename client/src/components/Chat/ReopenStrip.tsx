/**
 * A closed chat the server did not reopen: one row above its composer, with the
 * reason and the way to try again (ARCHIVE-BOOT-01). Never in place of the messages
 * or of the draft, which are there to be read and finished whatever the server says.
 */
import { RotateCw, TriangleAlert } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { CHAT_STRIP } from '../../lib/chatStripStyles';
import { reopenFailure } from '../../lib/reopenFailure';
import { useReopening } from '../../state/reopenings';

export function ReopenStrip({ topicId }: { topicId: string }) {
  const tr = useT();
  const { phase, reason, retry } = useReopening(topicId);
  if (phase !== 'failed') return null;
  const text = reopenFailure(tr, reason);
  return (
    <div data-testid="reopen-strip" role="alert" className={`${CHAT_STRIP} flex flex-shrink-0 items-center gap-2 border border-amber-200 bg-amber-50 px-3 py-1.5 text-mini text-amber-700 dark:border-amber-800/40 dark:bg-amber-900/20 dark:text-amber-400`}>
      <TriangleAlert size={14} aria-hidden="true" className="flex-shrink-0 text-amber-600 dark:text-amber-500" />
      <span className="line-clamp-2 min-w-0 flex-1" title={text}>{text}</span>
      <button type="button" data-testid="chat-reopen-retry" onClick={retry} className="flex flex-shrink-0 items-center gap-1 rounded-md bg-amber-500 px-3 py-1 text-white transition-colors hover:bg-amber-600 coarse:min-h-11">
        <RotateCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> {tr('common.retry')}
      </button>
    </div>
  );
}
