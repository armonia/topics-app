/**
 * What stands where data should be while there is none to show: reading, or
 * not read with «Retry». The third answer, «there is nothing», stays the
 * caller's own sentence and is said only once the source is `ok`.
 */
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import type { ReadSource } from '../../lib/readState';
import { Button } from '../../ui/primitives/Button';
import { Spinner } from '../../ui/primitives/Progress';
import { ErrorState, LoadingState } from '../../ui/primitives/States';

/** Asks the source again, and does not take a second click while it does. */
export function ReadRetry({ source, testId = 'read-again' }: { source: Pick<ReadSource, 'reread'>; testId?: string }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const again = () => { setBusy(true); void Promise.resolve(source.reread()).finally(() => { if (alive.current) setBusy(false); }); };
  return <Button variant="outline" size="compact" className="coarse:min-h-11" testId={testId} onClick={busy ? false : again}>{tr('common.retry')}</Button>;
}

/** The line beside rows that are already there while the rest is still on its way, or did not arrive. */
export function PartialRead({ source, testId }: { source: ReadSource; testId?: string }) {
  const tr = useT();
  if (source.state === 'ok') return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-app-border-subtle px-3 py-2 text-compact text-app-text-secondary first:border-t-0">
      {source.state === 'reading'
        ? <span role="status" className="flex items-center gap-2"><Spinner size={12} />{tr('freshness.reading')}</span>
        : <><span className="min-w-0 flex-1 basis-40">{tr('read.partial')}</span><ReadRetry source={source} testId={testId} /></>}
    </div>
  );
}

/** The inside of a box whose source is not `ok`; `title` and `body` when the caller knows more than «could not read». */
export function NotRead({ source, lines = 2, title, body, details, testId }: { source: ReadSource; lines?: number; title?: string; body?: string; details?: string; testId?: string }) {
  const tr = useT();
  if (source.state === 'reading') return <LoadingState compact lines={lines} title={tr('freshness.reading')} />;
  return <ErrorState compact title={title ?? tr('read.failed')} body={body ?? tr('read.failedWhy')} details={details} action={<ReadRetry source={source} testId={testId} />} />;
}
