/**
 * AN AUTOMATION WHOSE LAST ROUND FAILED (AUTO-05): which one, how many rounds in a row and since when, with the sign of
 * an error. The row of the hub has its own (`BellRows`, `failed`); this is a job of Topics, whose attention row says
 * only that the last round failed: the rest is read from its rounds when the bell opens.
 */
import { useEffect, useState } from 'react';
import '../../lib/i18n-bell-words';
import { useLocale, useT } from '../../hooks/useT';
import { repeatedFailure } from '../../lib/bellText';
import { failedRounds, failureWords, ROUNDS_READ, type FailedRounds } from '../../lib/failedRounds';
import type { InboxItem } from '../../lib/inboxModel';
import { FACT_SIGNALS } from '../../lib/rowState';
import { scheduledJobsApi } from '../../lib/scheduledJobs';
import { useSharedNow } from '../../state/useSharedNow';
import { OpenButton, RowShell, useBellButton } from './BellRows';

const BROKE = FACT_SIGNALS.error;

export function FailedJobRow({ item, first, onOpen }: { item: InboxItem; first: boolean; onOpen: (i: InboxItem) => void }) {
  const tr = useT();
  const locale = useLocale();
  const now = useSharedNow();
  const button = useBellButton('row');
  const again = repeatedFailure(item.title);
  const [read, setRead] = useState<FailedRounds | null>(null);
  useEffect(() => {
    let gone = false;
    // Not read: the row still says that the last round failed, which is what put it here.
    scheduledJobsApi.runs(item.id, ROUNDS_READ).then((runs) => { if (!gone) setRead(failedRounds(runs)); }, () => {});
    return () => { gone = true; };
    // A new failure moves the row's own turn: the rounds are read again.
  }, [item.id, item.seen.turnAt]);
  const words = failureWords(read ?? (again && { times: again.times, atLeast: false, since: null }), tr, locale, now);
  const title = again?.name ?? item.title;
  const open = () => onOpen(item);
  return (
    <RowShell
      attrs={{ 'data-testid': 'inbox-row', 'data-subject': item.subject, 'data-tier': item.tier }}
      icon={BROKE.sign!}
      tint={BROKE.ink}
      first={first}
      onOpen={open}
      wrap
      title={title}
      at={words ? null : item.since}
      full={[title, words ?? tr('bell.topics.jobFailed')].join(' · ')}
      second={<span className="truncate">{words ?? tr('bell.topics.jobFailed')}</span>}
      actions={<OpenButton onOpen={open} target="automation" label={tr('bell.open')} className={button.primary} />}
    />
  );
}
