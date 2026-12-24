/**
 * Today's free tokens per free-router channel, with what is left of each known
 * cap. One component for the model picker and the accounts pane, so both say
 * the same numbers. Reads the server relay of free-router's GET /v1/usage and
 * draws nothing when free-router is not configured (404) or does not answer.
 */
import { useLocale, useT } from '../../../hooks/useT';
import { freeUsageRows } from '../../../../../shared/free-models';
import { useFreeUsage } from './useFreeUsage';

export function FreeUsageNote({ variant }: { variant: 'picker' | 'pane' }) {
  const tr = useT();
  const locale = useLocale();
  const report = useFreeUsage();
  if (!report) return null;
  const { usedTokens, rows } = freeUsageRows(report);
  const n = (v: number) => v.toLocaleString(locale);
  const shown = variant === 'picker' ? rows.slice(0, 3) : rows;
  return (
    <div data-testid={`free-usage-${variant}`} className={variant === 'picker' ? 'mx-2 my-1 px-2.5 py-1.5 text-mini text-app-text-secondary' : 'mt-3 rounded-md bg-app-inset px-3 py-2 text-compact text-app-text'}>
      <div className="font-semibold">{tr('free.usage.today', { tokens: n(usedTokens) })}</div>
      {shown.map((c) => (
        <div key={c.id} data-testid="free-usage-row" className="flex gap-2 tabular-nums">
          <span className="min-w-0 flex-1 truncate">{c.id}</span>
          <span>{tr('free.usage.used', { tokens: n(c.tokens) })}</span>
          {c.cap && c.remaining !== null && (
            <span>{tr(c.cap.unit === 'tokens' ? 'free.usage.leftTokens' : 'free.usage.leftRequests', { n: n(c.remaining) })}</span>
          )}
          {c.benched && <span className="text-app-text-secondary">{tr('free.usage.benched')}</span>}
        </div>
      ))}
    </div>
  );
}
