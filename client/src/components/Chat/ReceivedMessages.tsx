/**
 * An item of the chat that is messages between sessions and nothing else: one
 * row another session wrote, or a run of them with one session, in either way.
 */
import { Pin, Reply } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { ChatMessage } from '../../types';
import { SessionMessages } from './SessionMessage';
import { itemEntries, type SessionRunItem } from './sessionRuns';

export function ReceivedMessages({ msg, fontSize, answers, pinned = false, onTogglePin, onReply }: {
  msg: SessionRunItem;
  fontSize?: number;
  answers?: readonly string[];
  pinned?: boolean;
  onTogglePin?: (msg: ChatMessage) => void;
  onReply?: (msg: ChatMessage) => void;
}) {
  const tr = useT();
  const entries = itemEntries(msg, answers);
  const actions = msg.sessionRun ? undefined : [
    ...(onReply ? [{ id: 'reply', label: tr('chat.message.reply'), icon: Reply, run: () => onReply(msg), separated: true }] : []),
    ...(onTogglePin ? [{ id: 'pin', label: tr(pinned ? 'sessionMessage.unpin' : 'chat.message.pin'), icon: Pin, run: () => onTogglePin(msg) }] : []),
  ];
  return (
    <div data-testid="session-messages" data-message-id={msg.id} className="my-1.5" style={fontSize ? { fontSize: `${fontSize}px` } : undefined}>
      <SessionMessages
        entries={entries}
        actions={actions}
        mark={pinned ? <Pin size={11} role="img" aria-label={tr('chat.message.pinnedMark')} data-testid="message-pinned-mark" className="flex-shrink-0 fill-current text-yellow-500" /> : undefined}
      />
    </div>
  );
}
