import '../../lib/chatWorkWords';
import { useT } from '../../hooks/useT';
import { ROW_LEAD_SLOT } from '../../lib/selectionStyles';
import { useWaitWords } from '../../state/chatStandsWaiting';
import { StateSign } from '../Shared/StateSign';
import type { WaitingWords } from '../Shared/useWaitingWords';
import { StateGlyph } from './StateGlyph';

interface WaitSignProps {
  /** The whole name of the row: cut in the column, it is read here. */
  name?: string;
  /** A chat says it in the words of the line over its field. */
  chat?: { id: string; sessionKey?: string };
  /** What any other row waits for, where it is known. */
  words?: string;
  waits?: WaitingWords | null;
  /** At the head of the row, in the arrow's column. */
  lead?: boolean;
  testId?: string;
}

/**
 * THE HOURGLASS OF A ROW. A row that waits is one line (LAYOUT-51): whose it is
 * and what it waits for are said here, under the pointer and to a screen reader.
 */
export function WaitSign({ chat, ...rest }: WaitSignProps) {
  return chat ? <ChatWaitSign {...rest} chat={chat} /> : <Sign {...rest} />;
}

/** Apart, so that only a row that waits reads what its chat waits for. */
function ChatWaitSign({ chat, ...rest }: WaitSignProps & { chat: NonNullable<WaitSignProps['chat']> }) {
  const words = useWaitWords(chat.id, chat.sessionKey);
  return <Sign {...rest} words={words ?? rest.words} />;
}

function Sign({ name, words, waits, lead, testId }: Omit<WaitSignProps, 'chat'>) {
  const tr = useT();
  const said = words ?? tr('rowState.waiting');
  // A chat waiting on a child names it; how many are at work under that child is said too.
  const say = [name, said, waits?.via !== said ? waits?.via : null].filter(Boolean).join(' · ');
  if (!lead) return <StateSign state="waiting" shape label={say} waits={waits} testId={testId} />;
  return <span role="img" aria-label={say} title={say} data-waiting-on={waits?.on} className={ROW_LEAD_SLOT}><StateGlyph state="waiting" /></span>;
}
