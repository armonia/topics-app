import { useEffect, useState } from 'react';
import { ServerCrash } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { watchServerNotice, type ServerNotice } from '../../lib/shell/serverNotice';
import { SystemNotice } from './SystemNotice';

/** Which notice was closed, kept for as long as the window lives: a reload must not bring it back. */
const DISMISSED_KEY = 'server-notice-dismissed';

const TEXTS = {
  bun: { title: 'notices.server.back', why: 'notices.server.back.why', tone: 'info' },
  busy: { title: 'notices.server.busy', why: 'notices.server.busy.why', tone: 'danger' },
  preparing: { title: 'notices.server.preparing', why: 'notices.server.preparing.why', tone: 'info' },
  down: { title: 'notices.server.down', why: 'notices.server.down.why', tone: 'danger' },
} as const;

function readDismissed(): string | null {
  try { return sessionStorage.getItem(DISMISSED_KEY); } catch { return null; }
}

function keepDismissed(notice: ServerNotice | null) {
  try {
    if (notice) sessionStorage.setItem(DISMISSED_KEY, notice);
    else sessionStorage.removeItem(DISMISSED_KEY);
  } catch { /* storage refused: closed until the reload only */ }
}

/** The shell started another server than the one this version carries, or has none answering yet: said in plain words. */
export function ServerFallbackNotice() {
  const tr = useT();
  const [notice, setNotice] = useState<ServerNotice | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  useEffect(() => watchServerNotice((next) => {
    setNotice(next);
    // The news is over: the same one, later, is news again.
    if (next) return;
    keepDismissed(null);
    setDismissed(null);
  }), []);

  if (!notice || notice === dismissed) return null;
  const text = TEXTS[notice];
  return (
    <SystemNotice
      id="server" tone={text.tone} icon={<ServerCrash size={14} aria-hidden="true" />}
      title={tr(text.title)} testId="server-fallback-notice"
      onDismiss={() => { keepDismissed(notice); setDismissed(notice); }}
    >
      <p>{tr(text.why)}</p>
    </SystemNotice>
  );
}
