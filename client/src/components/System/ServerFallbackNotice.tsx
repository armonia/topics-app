import { useEffect, useState } from 'react';
import { ServerCrash } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { watchServerNotice, type ServerNotice } from '../../lib/shell/serverNotice';
import { SystemNotice } from './SystemNotice';

/** The shell started another server than the one this version carries, or cannot start it yet: said in plain words. */
export function ServerFallbackNotice() {
  const tr = useT();
  const [notice, setNotice] = useState<ServerNotice | null>(null);
  const [dismissed, setDismissed] = useState<ServerNotice | null>(null);
  useEffect(() => watchServerNotice(setNotice), []);

  if (!notice || notice === dismissed) return null;
  const busy = notice === 'busy';
  return (
    <SystemNotice
      id="server" tone={busy ? 'danger' : 'info'} icon={<ServerCrash size={14} aria-hidden="true" />}
      title={tr(busy ? 'notices.server.busy' : 'notices.server.back')} testId="server-fallback-notice"
      onDismiss={() => setDismissed(notice)}
    >
      <p>{tr(busy ? 'notices.server.busy.why' : 'notices.server.back.why')}</p>
    </SystemNotice>
  );
}
