/** ONE LOCAL WAIT, as a person reads it: what it waits for, since when, until when, and the button that withdraws it. */
import { Clock, X } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useLocale, useT } from '../../hooks/useT';
import { localWaitSubject, type LocalWaitView } from '../../state/localWaits';
import '../../lib/i18n-local-waits-words';

function stamp(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function LocalWaitRow({ wait, onCancel, cancelling, chat }: {
  wait: LocalWaitView;
  onCancel: (id: string) => void;
  cancelling: boolean;
  /** In the list of every chat's waits: whose it is, instead of the path it watches, which only its own chat explains. */
  chat?: string;
}) {
  const tr = useT();
  const locale = useLocale();
  return (
    <li className="flex items-start gap-2 px-2.5 py-1.5 text-compact" data-testid="local-wait" data-wait-id={wait.id}>
      <Clock size={14} className="mt-0.5 flex-shrink-0 text-app-text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="break-words text-app-text" data-testid="local-wait-text">
          {chat ?? tr(localWaitSubject(wait), { target: wait.target, text: wait.contains ?? '' })}
        </p>
        <p className="break-words text-app-text-secondary">{chat && `${tr(wait.kind === 'file' ? 'localWait.short.file' : 'localWait.short.process')} · `}{tr('localWait.times', { since: stamp(wait.since, locale), expires: stamp(wait.expiresAt, locale) })}</p>
      </div>
      <span data-testid="local-wait-cancel" className="flex-shrink-0">
        <Button variant="ghost" size="sm" icon={X} onClick={cancelling ? false : () => onCancel(wait.id)} title={tr('localWait.cancelAria', { target: chat ? `«${chat}»` : wait.target })}>
          {tr('localWait.cancel')}
        </Button>
      </span>
    </li>
  );
}
