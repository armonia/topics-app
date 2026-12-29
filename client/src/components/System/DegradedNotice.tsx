import { useEffect, useState } from 'react';
import { ServerOff } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { clearBootDegraded, degradedNotice, watchBootDegraded, type BootDegraded } from '../../lib/shell/bootDegraded';
import type { ConnectionStatus } from '../../types';
import { SystemNotice } from './SystemNotice';

/**
 * The shell waits for a server this machine had and has no more: nothing comes back by itself, so «reconnecting» would
 * be a lie. It names the cause and prints the marker's whole path, the only way out for a shell too old for the button.
 */
export function DegradedNotice({ wsStatus }: { wsStatus?: ConnectionStatus }) {
  const tr = useT();
  const [degraded, setDegraded] = useState<BootDegraded | null>(null);
  const [degradedFixFailed, setDegradedFixFailed] = useState(false);
  const connected = wsStatus === 'connected';
  // IT KEEPS ASKING, AND IT BELIEVES THE LAST ANSWER. Stopping at the first yes
  // left the sentence and its button up after the shell had retracted the
  // verdict, and the button then answered "not degraded" (card c0faad1d): the
  // shell publishes the marker path before the search and takes it back on the
  // branch where deleting the marker changes nothing.
  useEffect(() => {
    if (connected) return;
    return watchBootDegraded((d) => {
      setDegraded(d);
      // A failure message about a marker the shell no longer names would outlive
      // its subject.
      if (!d) setDegradedFixFailed(false);
    });
  }, [connected]);
  const degradedLines = degradedNotice(degraded, wsStatus);

  if (!degradedLines) return null;
  return (
    <SystemNotice
      id="degraded" tone="danger" icon={<ServerOff size={14} aria-hidden="true" />} title={tr('notices.degraded')} testId="boot-degraded-notice"
      actions={[{
        label: tr('statusBar.degraded.fix'), testId: 'boot-degraded-fix',
        run: () => {
          setDegradedFixFailed(false);
          // Reached only when nothing happened: a success never returns here.
          void clearBootDegraded().then(() => setDegradedFixFailed(true));
        },
      }]}
    >
      <p>{tr(degradedLines.whyKey, { port: degradedLines.port })}</p>
      <p>{tr(degradedLines.wayOutKey)}</p>
      <p className="select-text break-all font-mono">{degradedLines.markerPath}</p>
      {degradedFixFailed && <p role="alert">{tr('statusBar.degraded.fixFailed')}</p>}
    </SystemNotice>
  );
}
