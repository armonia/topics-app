/** One line saying this chat's automatic turn waits because the Mac is full. Nothing otherwise. */
import { useT } from '../../hooks/useT';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { useQueuedTurn } from '../../state/turnQueue';

export function TurnQueuedStrip({ sessionKey }: { sessionKey: string }) {
  const tr = useT();
  const reason = useQueuedTurn(sessionKey);
  if (!reason) return null;
  return (
    <p className={`${CHAT_STRIP_NEUTRAL} shrink-0 px-2.5 py-1.5 text-compact`} role="status" data-testid="turn-queued-strip">
      {tr(`turnQueue.${reason}`)}
    </p>
  );
}
