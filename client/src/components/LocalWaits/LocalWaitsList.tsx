/** Every open local wait, all chats together, next to the waits for a mail. Nothing when there are none. */
import { useTopics } from '../../contexts/TopicsContext';
import { useT } from '../../hooks/useT';
import { topicBySessionKey } from '../../lib/topicList';
import { useLocalWaits } from '../../state/localWaits';
import { useNeedTopics } from '../../state/topicNeeds';
import { LocalWaitRow } from './LocalWaitRow';
import '../../lib/i18n-local-waits-words';

export function LocalWaitsList() {
  const tr = useT();
  const topics = useTopics();
  const { waits, cancel, cancelling, failed } = useLocalWaits();
  useNeedTopics(waits.map((w) => w.sessionKey));
  if (!waits.length) return null;
  return (
    <section className="border-t border-app-border/60 pt-px pb-0.75" data-testid="local-waits-list" aria-labelledby="local-waits-list-title">
      <h3 id="local-waits-list-title" className="flex items-center gap-2 px-3 py-1 text-mini font-medium uppercase tracking-wide text-app-text-muted">
        <span>{tr('localWait.list.title')}</span>
        <span className="normal-case tracking-normal tabular-nums">{tr('localWait.list.count', { n: waits.length })}</span>
      </h3>
      <ul>
        {waits.map((w) => <LocalWaitRow key={w.id} wait={w} chat={topicBySessionKey(topics, w.sessionKey)?.name || tr('localWait.someChat')} onCancel={(id) => { void cancel(id); }} cancelling={cancelling === w.id} />)}
      </ul>
      {failed && <p className="px-3 pb-1.5 text-compact" role="alert">{tr('localWait.cancelFailed')}</p>}
    </section>
  );
}
