import { useEffect, useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { chatApi } from '../../lib/apiChat';
import { addCatalogue } from '../../lib/i18n';
import { CHANNEL_MARKS } from '../../lib/brandIcons';
import { scheduleWords } from '../Agents/scheduleWords';
import type { AskableJobView } from '../../../../shared/types';

const CHANNEL_BRAND: Record<string, string> = { discord: 'Discord', whatsapp: 'WhatsApp', telegram: 'Telegram' };

/** The cadence words live in the Agents page chunk, which a chat does not load on its own. */
async function loadCadenceWords(): Promise<void> {
  const [it, en] = await Promise.all([import('../../lib/i18n-agents-it'), import('../../lib/i18n-agents-en')]);
  addCatalogue('it', it.default);
  addCatalogue('en', en.default);
}

/**
 * The scheduled jobs an `ask_user_question` option switches on, under the option, BEFORE the click
 * (SCHED-16): name, time and recipient, and whether the click will really switch each one on.
 */
export function AskEnabledJobs({ sessionKey, toolCallId, jobIds }: { sessionKey: string; toolCallId: string; jobIds: string[] }) {
  const tr = useT();
  const key = [sessionKey, toolCallId, jobIds.join(',')].join('\n');
  const [read, setRead] = useState<{ key: string; jobs: AskableJobView[] } | null>(null);
  const jobs = read?.key === key ? read.jobs : null;
  useEffect(() => {
    const ac = new AbortController();
    const [chat, call, idList] = key.split('\n');
    const ids = idList!.split(',');
    Promise.all([chatApi.askableJobs(chat!, call!, ids, ac.signal), loadCadenceWords()])
      .then(([r]) => { if (!ac.signal.aborted) setRead({ key, jobs: r.jobs }); })
      .catch(() => { if (!ac.signal.aborted) setRead({ key, jobs: ids.map((jobId) => ({ jobId, verdict: 'not_found' as const })) }); });
    return () => ac.abort();
  }, [key]);

  const when = (j: AskableJobView): string => {
    const s = j.schedule;
    if (!s) return '';
    const date = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
    if (s.kind === 'at') return s.at ? date(s.at) : '';
    const words = scheduleWords(s as Parameters<typeof scheduleWords>[0]);
    // A cadence with no words is shown as written, with the next time it would run.
    const cadence = words.key === 'agents.when.custom' ? `${s.expr ?? ''} ${s.tz ?? ''}`.trim() : tr(words.key, words.key === 'agents.when.weekly' ? { ...words.params, day: tr(`agents.day.${words.params.day}`) } : words.params);
    return j.next ? `${cadence} · ${tr('ask.enables.next')} ${date(j.next)}` : cadence;
  };
  // A channel with a brand mark is drawn with it, never spelled out.
  const recipient = (deliver: unknown): ReactNode => {
    const d = deliver as { to?: string; channel?: string; chat?: string; thread?: string } | null | undefined;
    if (!d) return tr('ask.enables.inApp');
    if (d.to === 'owner') return tr('ask.enables.toOwner');
    const brand = CHANNEL_BRAND[d.channel ?? ''];
    const Mark = brand ? CHANNEL_MARKS[brand] : undefined;
    return (
      <>
        {tr('ask.enables.to')} {Mark && <Mark className="inline h-3 w-3 align-[-1px]" aria-label={brand} />}{' '}
        {[d.to, Mark ? undefined : d.channel, d.chat, d.thread].filter(Boolean).join(' · ')}
      </>
    );
  };
  const why = (j: AskableJobView): string | null => {
    if (j.verdict === 'not_found') return tr('ask.enables.notFound');
    if (j.verdict === 'changed') return tr('ask.enables.changed');
    if (j.verdict === 'already_on') return tr('ask.enables.alreadyOn');
    return null;
  };

  return (
    <div className="mt-1 text-compact leading-snug" data-testid="ask-enables">
      <div className="text-mini uppercase tracking-wide text-app-text-muted">{tr('ask.enables.heading')}</div>
      {jobs === null ? (
        <div className="text-app-text-muted">{tr('ask.enables.loading')}</div>
      ) : (
        <ul className="space-y-1">
          {jobs.map((j) => (
            <li key={j.jobId} data-testid="ask-enables-job" data-verdict={j.verdict} className="min-w-0 break-words [overflow-wrap:anywhere]">
              {/* A job that was not found has no name: the reason below says it, never its id. */}
              {j.name && <div className={j.verdict === 'switchable' ? 'text-app-text' : 'text-app-text-muted line-through'}>{j.name}</div>}
              {j.schedule && <div className="text-app-text-secondary">{when(j)} · {recipient(j.deliver)}</div>}
              {j.runs && <div className="text-mini text-app-text-muted line-clamp-2">{tr('ask.enables.runs')}: {j.runs}</div>}
              {why(j) && <div className="text-mini text-amber-700 dark:text-amber-400">{why(j)}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
