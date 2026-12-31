import { useEffect, useState } from 'react';
import { ServerCrash } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { retryServer, SERVER_NOTICE_TONES, watchServerNotice, type ServerNotice, type ServerReport } from '../../lib/shell/serverNotice';
import { SystemNotice } from './SystemNotice';

/** Which notice was closed, kept for as long as the window lives: a reload must not bring it back. */
const DISMISSED_KEY = 'server-notice-dismissed';

const TEXTS = {
  busy: { title: 'notices.server.busy', why: 'notices.server.busy.why' },
  preparing: { title: 'notices.server.preparing', why: 'notices.server.preparing.why' },
  down: { title: 'notices.server.down', why: 'notices.server.down.why' },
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

/** The shell has no server answering yet, or gave up starting it: said in plain words, with the way to try again. */
export function ServerStartNotice() {
  const tr = useT();
  const [report, setReport] = useState<ServerReport | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  useEffect(() => watchServerNotice((next) => {
    setReport(next);
    // The news is over: the same one, later, is news again.
    if (next) return;
    keepDismissed(null);
    setDismissed(null);
  }), []);

  if (!report || report.state === dismissed) return null;
  const { state, retry } = report;
  const text = TEXTS[state];
  return (
    <SystemNotice
      id="server" tone={SERVER_NOTICE_TONES[state]} icon={<ServerCrash size={14} aria-hidden="true" />}
      title={tr(text.title)} testId="server-notice"
      actions={retry ? [{
        label: tr('notices.server.retry'), testId: 'server-notice-retry',
        run: () => {
          // Gone at once: the next answer of the shell says how the new round goes.
          void retryServer().then((taken) => { if (taken) setReport(null); });
        },
      }] : []}
      onDismiss={() => { keepDismissed(state); setDismissed(state); }}
    >
      <p>{tr(text.why)}</p>
    </SystemNotice>
  );
}
