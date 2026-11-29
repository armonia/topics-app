/**
 * ONE WAIT FOR A MAIL, as a person reads it (rule P6): who it waits for, on which mailbox, since when, until when,
 * and the state when it cannot be answered: no mailbox, last read failed, expired. Shared by the card drawer, the
 * chat and the list of open waits, so the three say it the same way.
 */
import { AlertTriangle, Clock, Mail, X } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import MAIL_WAITS_IT from '../../lib/i18n-mail-waits-it';
import MAIL_WAITS_EN from '../../lib/i18n-mail-waits-en';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import type { MailWaitView } from '../../state/mailWaits';

addCatalogue('it', MAIL_WAITS_IT);
addCatalogue('en', MAIL_WAITS_EN);

function stamp(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function MailWaitRow({ wait, onCancel, cancelling, ownerLabel }: {
  wait: MailWaitView;
  onCancel: (id: string) => void;
  cancelling: boolean;
  /** The list shows whose wait it is; the drawer and the chat already say it. */
  ownerLabel?: string;
}) {
  const tr = useT();
  const locale = useLocale();
  const values = { from: wait.from, mailbox: wait.mailbox, since: stamp(wait.since, locale), expires: stamp(wait.expiresAt, locale) };
  const expired = wait.health === 'expired';
  const Icon = expired ? Clock : wait.health === 'ok' ? Mail : AlertTriangle;
  const stateText = wait.health === 'noMailbox'
    ? tr('mailWait.noMailbox', values)
    : wait.health === 'lastReadFailed'
      ? tr('mailWait.lastReadFailed', { n: wait.failures, error: wait.error ?? '' })
      : expired ? tr('mailWait.expired', values) : null;
  const tone = wait.health === 'lastReadFailed' ? DANGER_TEXT : wait.health === 'noMailbox' ? WARNING_TEXT : 'text-app-text-secondary';
  return (
    <li
      className="flex items-start gap-2 px-2.5 py-1.5 text-compact"
      data-testid="mail-wait"
      data-wait-id={wait.id}
      data-health={wait.health}
    >
      <Icon size={14} className={`mt-0.5 flex-shrink-0 ${wait.health === 'ok' ? 'text-app-text-muted' : tone}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="break-words text-app-text" data-testid="mail-wait-text">
          {ownerLabel && <span className="mr-1.5 rounded bg-app-hover px-1 text-mini text-app-text-muted">{ownerLabel}</span>}
          {tr(expired ? 'mailWait.expiredText' : 'mailWait.text', values)}
          {wait.subjectContains ? ` · ${tr('mailWait.subject', { subject: wait.subjectContains })}` : ''}
        </p>
        {stateText && <p className={`break-words ${tone}`} data-testid="mail-wait-state" role="status">{stateText}</p>}
      </div>
      {!expired && (
        <button
          type="button"
          onClick={() => onCancel(wait.id)}
          disabled={cancelling}
          aria-label={tr('mailWait.cancelAria', { from: wait.from })}
          className="tap-expand flex flex-shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium text-app-text-secondary hover:bg-app-hover hover:text-app-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50 coarse:min-h-11 coarse:px-2"
          data-testid="mail-wait-cancel"
        >
          <X size={12} aria-hidden="true" />
          {tr('mailWait.cancel')}
        </button>
      )}
    </li>
  );
}
