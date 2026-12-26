/** ONE LOCAL WAIT, as a person reads it: what it waits for, since when, until when, and the button that withdraws it. */
import { Clock, X } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useLocale, useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import LOCAL_WAITS_IT from '../../lib/i18n-local-waits-it';
import LOCAL_WAITS_EN from '../../lib/i18n-local-waits-en';
import type { LocalWaitView } from '../../state/localWaits';

addCatalogue('it', LOCAL_WAITS_IT);
addCatalogue('en', LOCAL_WAITS_EN);

function stamp(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date);
}

function subjectKey(wait: LocalWaitView): string {
  if (wait.kind !== 'file') return `localWait.${wait.kind}`;
  if (wait.contains !== null) return 'localWait.contains';
  return wait.onChange ? 'localWait.changes' : 'localWait.exists';
}

export function LocalWaitRow({ wait, onCancel, cancelling }: { wait: LocalWaitView; onCancel: (id: string) => void; cancelling: boolean }) {
  const tr = useT();
  const locale = useLocale();
  return (
    <li className="flex items-start gap-2 px-2.5 py-1.5 text-compact" data-testid="local-wait" data-wait-id={wait.id}>
      <Clock size={14} className="mt-0.5 flex-shrink-0 text-app-text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="break-words text-app-text" data-testid="local-wait-text">
          {tr(subjectKey(wait), { target: wait.target, text: wait.contains ?? '' })}
        </p>
        <p className="break-words text-app-text-secondary">{tr('localWait.times', { since: stamp(wait.since, locale), expires: stamp(wait.expiresAt, locale) })}</p>
      </div>
      <span data-testid="local-wait-cancel" className="flex-shrink-0">
        <Button variant="ghost" size="sm" icon={X} onClick={cancelling ? false : () => onCancel(wait.id)} title={tr('localWait.cancelAria', { target: wait.target })}>
          {tr('localWait.cancel')}
        </Button>
      </span>
    </li>
  );
}
