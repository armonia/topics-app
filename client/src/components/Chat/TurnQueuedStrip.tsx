import { useT } from '../../hooks/useT';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { useTurnQueued } from '../../state/turnQueued';

/** The one line of a chat whose own turn is waiting for room on the machine. */
export function TurnQueuedStrip({ sessionKey }: { sessionKey: string | null }) {
  const tr = useT();
  if (!useTurnQueued(sessionKey)) return null;
  return (
    <div data-testid="turn-queued-strip" className={`${CHAT_STRIP_NEUTRAL} px-3 py-1.5 text-mini flex-shrink-0`} role="status">
      {tr('chat.turnQueued')}
    </div>
  );
}
