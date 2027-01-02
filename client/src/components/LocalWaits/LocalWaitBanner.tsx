/** The banner of a chat that waits for a file, a process or a launchd job. Nothing when it waits for none. */
import { useT } from '../../hooks/useT';
import { CHAT_STRIP, CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import type { useLocalWaits } from '../../state/localWaits';
import { LocalWaitRow } from './LocalWaitRow';
import '../../lib/i18n-local-waits-words';

export function LocalWaitBanner({ state }: { state: ReturnType<typeof useLocalWaits> }) {
  const tr = useT();
  const { waits, cancel, cancelling, failed } = state;
  if (!waits.length) return null;
  return (
    <section className={`${CHAT_STRIP} ${CHAT_STRIP_NEUTRAL} shrink-0`} data-testid="local-wait-banner" aria-label={tr('localWait.list.title')}>
      <ul className="divide-y divide-app-border/40">
        {waits.map((w) => <LocalWaitRow key={w.id} wait={w} onCancel={(id) => { void cancel(id); }} cancelling={cancelling === w.id} />)}
      </ul>
      {failed && <p className="px-2.5 pb-1.5 text-compact" role="alert">{tr('localWait.cancelFailed')}</p>}
    </section>
  );
}
