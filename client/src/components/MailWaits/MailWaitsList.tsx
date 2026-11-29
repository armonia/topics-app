/** The list of the waits for a mail, open and lately expired, all owners together (rule P6). Nothing when there are none. */
import { useT } from '../../hooks/useT';
import { useMailWaits } from '../../state/mailWaits';
import { MailWaitRow } from './MailWaitRow';

export function MailWaitsList() {
  const tr = useT();
  const { waits, cancel, cancelling, failed } = useMailWaits();
  if (!waits.length) return null;
  const open = waits.filter((w) => w.status === 'open').length;
  return (
    <section className="border-t border-app-border/60 pt-px pb-0.75" data-testid="mail-waits-list" aria-labelledby="mail-waits-list-title">
      <h3 id="mail-waits-list-title" className="flex items-center gap-2 px-3 py-1 text-mini font-medium uppercase tracking-wide text-app-text-muted">
        <span>{tr('mailWait.list.title')}</span>
        <span className="normal-case tracking-normal tabular-nums" data-testid="mail-waits-count">{tr('mailWait.list.count', { n: open })}</span>
      </h3>
      <ul>
        {waits.map((w) => (
          <MailWaitRow key={w.id} wait={w} ownerLabel={tr(`mailWait.owner.${w.ownerKind}`)} onCancel={(id) => { void cancel(id); }} cancelling={cancelling === w.id} />
        ))}
      </ul>
      {failed && <p className="px-3 pb-1.5 text-compact" role="alert">{tr('mailWait.cancelFailed')}</p>}
    </section>
  );
}
