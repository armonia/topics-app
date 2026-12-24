/**
 * THE FREE MODELS, one row at the foot of the providers: closed it says how many
 * there are and what they did today, open each is a row like the ones above,
 * with a bar only where its limit is known. Nothing where there is no router.
 */
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { ChevronDown, ChevronRight, Gift } from 'lucide-react';
import { freeUsageRows } from '../../../../../shared/free-models';
import { useLocale, useT } from '../../../hooks/useT';
import { PressArea } from '../../../ui/primitives/Bare';
import { useFreeUsage } from '../../Shared/FreeUsage/FreeUsageNote';
import { QuotaBar } from '../../Shared/QuotaBar';
import { COLUMNS, LINE } from './providerGrid';

const CHEVRON = 'absolute right-3.5 top-4.5 text-app-text-muted @3xl:static';

export function FreeModelsRow() {
  const tr = useT();
  const locale = useLocale();
  const report = useFreeUsage();
  const [open, setOpen] = useState(false);
  const { usedTokens, rows } = freeUsageRows(report);
  if (!report || rows.length === 0) return null;
  const n = (v: number) => v.toLocaleString(locale);
  return (
    <div data-testid="settings-free-models" data-open={open}>
      <PressArea
        aria-expanded={open} aria-controls={open ? 'settings-free-models-list' : undefined} onClick={() => setOpen(!open)}
        className={`relative block w-full px-3.5 py-2.5 text-left transition-colors hover:bg-app-hover ${COLUMNS}`}
      >
        <span className="flex min-w-0 items-center gap-2.5 pr-6 @3xl:pr-0">
          <span className="flex h-8 w-8 flex-none items-center justify-center rounded-lg border border-app-border bg-surface text-app-text"><Gift size={15} aria-hidden="true" /></span>
          <span className="min-w-0 truncate text-prose font-medium text-app-text">{tr('settings.freeModels')} · {rows.length}</span>
        </span>
        <span className="mt-2 block text-compact tabular-nums text-app-text-secondary @3xl:mt-0">{tr('free.usage.today', { tokens: n(usedTokens) })}</span>
        {open ? <ChevronDown size={15} aria-hidden="true" className={CHEVRON} /> : <ChevronRight size={15} aria-hidden="true" className={CHEVRON} />}
      </PressArea>
      {open && (
        <ul id="settings-free-models-list" className="divide-y divide-app-border border-t border-app-border bg-app-inset">
          {rows.map((c) => (
            <li key={c.id} data-testid="settings-free-model" className={`px-3.5 py-2 text-compact text-app-text ${COLUMNS}`}>
              <span className="block truncate" title={c.id}>{c.id}</span>
              <span className={`mt-1 tabular-nums @3xl:mt-0 ${LINE}`}>
                <span className="text-app-text-secondary">{c.benched ? tr('free.usage.benched') : tr('free.usage.used', { tokens: n(c.tokens) })}</span>
                {c.cap && c.remaining !== null ? (
                  <>
                    <span className="order-3 col-span-2 @3xl:order-none @3xl:col-span-1"><QuotaBar label={c.id} pct={100 - (c.remaining / c.cap.limit) * 100} /></span>
                    <span className="text-right text-app-text-secondary @3xl:col-span-2 @3xl:text-left">{tr(c.cap.unit === 'tokens' ? 'free.usage.leftTokens' : 'free.usage.leftRequests', { n: n(c.remaining) })}</span>
                  </>
                ) : <span className="text-right text-app-text-secondary @3xl:col-span-3 @3xl:text-left">{tr('settings.freeModels.none')}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
