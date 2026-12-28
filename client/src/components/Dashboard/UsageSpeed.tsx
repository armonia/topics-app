/**
 * Is it going faster than usual? (USAGE-40) One chart: the quota used on each
 * of the last seven days, and a mark where the same day usually is.
 */
import { useLocale, useT } from '../../hooks/useT';
import type { QuotaUse } from '../../../../shared/quota-use';
import { speedOf } from '../../lib/quotaUse';
import type { ReadSource } from '../../lib/readState';
import { NotRead } from '../Shared/NotRead';
import { CARD } from './hubUsageUi';
import { QUIET } from './UsageRows';

export function UsageSpeed({ use, source }: { use: QuotaUse | null; source: ReadSource }) {
  const tr = useT();
  const locale = useLocale();
  const week = use?.week ?? [];
  const speed = speedOf(week);
  const read = source.state === 'ok' && use?.read === true && week.length > 0;
  const title = !read ? tr('quotaUse.speed.ask') : speed.kind === 'unknown' ? tr('quotaUse.speed.unknown') : speed.kind === 'faster' || speed.kind === 'slower' ? tr(`quotaUse.speed.${speed.kind}`, { pct: `${speed.pct}%` }) : tr(`quotaUse.speed.${speed.kind}`);
  const top = Math.max(1, ...week.flatMap((d) => [d.used, d.usual ?? 0]));
  return (
    <section data-testid="usage-speed" data-speed={read ? speed.kind : undefined} data-read={source.state} className={`${CARD} flex min-h-70 min-w-0 flex-col overflow-hidden`}>
      <div className="px-3 pt-3">
        <h2 data-testid="usage-speed-title" className="m-0 text-prose font-semibold text-app-text-heading">{title}</h2>
        {read && <p className={`m-0 mt-px text-mini ${QUIET}`}>{tr(speed.kind === 'unknown' ? 'quotaUse.speed.unknownWhy' : 'quotaUse.speed.against')}</p>}
      </div>
      {source.state !== 'ok' ? <NotRead source={source} lines={3} title={tr('quotaUse.speed.failed')} />
        : !read ? <p className={`m-0 px-3 py-3 text-compact ${QUIET}`}>{tr('quotaUse.who.neverRead')}</p> : (
          <>
            <div className="flex min-h-45 flex-1 gap-2.5 p-3 pb-2.5 text-mini tabular-nums @max-lg:gap-1.75">
              {week.map((d, i) => {
                const today = i === week.length - 1;
                const day = today ? tr('quotaUse.speed.today') : new Date(d.dayMs).toLocaleDateString(locale === 'it' ? 'it-IT' : 'en-US', { weekday: 'short' });
                const used = `${Math.round(d.used)}%`;
                const spoken = d.usual === null ? tr('quotaUse.speed.day', { day, used }) : tr('quotaUse.speed.dayUsual', { day, used, usual: `${Math.round(d.usual)}%` });
                return (
                  <div key={d.dayMs} data-testid="usage-day" role="img" aria-label={spoken} title={spoken} className={`flex min-w-0 flex-1 flex-col items-center gap-1.25 ${today ? 'font-semibold text-app-text' : 'text-app-text-muted'}`}>
                    <span className="text-app-text">{used}</span>
                    <span className="relative w-full max-w-8.5 flex-1">
                      <span className="absolute inset-x-0 bottom-0 rounded-t-xs bg-primary" style={{ height: `${(100 * d.used) / top}%` }} />
                      {d.usual !== null && <span className="absolute -inset-x-1 h-0.5 translate-y-1/2 rounded-[1px] bg-app-text ring-1 ring-surface" style={{ bottom: `${(100 * d.usual) / top}%` }} />}
                    </span>
                    <span>{day}</span>
                  </div>
                );
              })}
            </div>
            <div className="flex flex-wrap gap-x-3.5 gap-y-1 border-t border-app-border-subtle px-3 py-1.75 text-mini text-app-text-muted">
              <span className="inline-flex items-center gap-1.25"><i className="h-2 w-2 rounded-[2px] bg-primary" />{tr('quotaUse.speed.legendUsed')}</span>
              <span className="inline-flex items-center gap-1.25"><i className="h-0.5 w-3 bg-app-text" />{tr('quotaUse.speed.legendUsual')}</span>
            </div>
          </>
        )}
    </section>
  );
}
