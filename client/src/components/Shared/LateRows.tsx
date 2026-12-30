import { useEffect, useState, type ReactNode } from 'react';
import { beginWait, endWait } from '../../lib/openingWait';

/**
 * What announces a loading chat, kept unseen until the chat is late
 * (`openingWait.ts`). In the page from the start and shown by CSS: no timer and no
 * render of the list, and a tab that was hidden starts its wait when it is seen.
 */
export function LateRows({ chat, children }: { chat: string; children: ReactNode }) {
  const [delay] = useState(() => beginWait(chat));
  useEffect(() => () => endWait(chat), [chat]);
  return (
    <div className="late-rows absolute inset-0 pointer-events-none" style={{ animationDelay: `${delay}ms` }}>
      {children}
    </div>
  );
}
