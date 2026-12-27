/**
 * The line under the composer that says a chat operation failed.
 *
 * While the server is unreachable or restarting a transport failure is not
 * drawn: the connection notice above already says it, once.
 */
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { useServerUnreachable } from '../../lib/connectionProgress';
import { networkFailureOf, retryChatFailure, type ChatOperation } from '../../lib/chatNetworkError';

const SENTENCE: Record<ChatOperation, string> = {
  reply: 'chat.netError.reply',
  history: 'chat.netError.history',
  edit: 'chat.netError.edit',
  regenerate: 'chat.netError.regenerate',
  delete: 'chat.netError.delete',
  switch: 'chat.netError.switch',
  answer: 'chat.netError.answer',
};

export function ChatErrorLine({ error, sessionKey, onResend }: {
  error: string | null;
  sessionKey: string;
  /** Sends what the composer holds: the retry of an answer that stayed in it. */
  onResend: () => void;
}) {
  const tr = useT();
  const unreachable = useServerUnreachable();
  const operation = networkFailureOf(error);
  if (!error || (operation && unreachable)) return null;
  if (!operation) return <div data-testid="chat-error" className="text-red-500 text-mini px-3 pb-1.5">{error}</div>;
  return (
    <div data-testid="chat-error" role="alert" className="flex items-center gap-2 px-3 pb-1.5 text-mini text-red-500">
      <span className="min-w-0 flex-1">{tr(SENTENCE[operation])}</span>
      <Button
        variant="danger"
        size="sm"
        testId="chat-error-retry"
        onClick={() => { if (operation === 'answer') onResend(); else retryChatFailure(sessionKey); }}
        className="coarse:min-h-11"
      >
        {tr('chat.netError.retry')}
      </Button>
    </div>
  );
}
