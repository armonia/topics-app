/**
 * The banner of a card or a chat that waits for a mail (rule P6). Nothing when it waits for none. The same strip
 * geometry as the chat's other strips, so it also sits well above the drawer's thread.
 */
import { useT } from '../../hooks/useT';
import { CHAT_STRIP, CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { useMailWaits } from '../../state/mailWaits';
import { MailWaitRow } from './MailWaitRow';

export function MailWaitBanner({ ownerKind, ownerId }: { ownerKind: 'card' | 'chat'; ownerId: string }) {
  return <MailWaitStrip state={useMailWaits({ kind: ownerKind, id: ownerId })} />;
}

/** The same strip over waits already read: the chat reads them once, for its row too. */
export function MailWaitStrip({ state }: { state: ReturnType<typeof useMailWaits> }) {
  const tr = useT();
  const { waits, cancel, cancelling, failed } = state;
  if (!waits.length) return null;
  return (
    <section className={`${CHAT_STRIP} ${CHAT_STRIP_NEUTRAL} shrink-0`} data-testid="mail-wait-banner" aria-label={tr('mailWait.list.title')}>
      <ul className="divide-y divide-app-border/40">
        {waits.map((w) => <MailWaitRow key={w.id} wait={w} onCancel={(id) => { void cancel(id); }} cancelling={cancelling === w.id} />)}
      </ul>
      {failed && <p className="px-2.5 pb-1.5 text-compact" role="alert" data-testid="mail-wait-error">{tr('mailWait.cancelFailed')}</p>}
    </section>
  );
}
