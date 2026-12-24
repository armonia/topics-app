/** Mounts, out of sight, the pages `offscreenAgentPages` holds (TOPIC-BROWSER-06). */
import { lazy, Suspense, useSyncExternalStore } from 'react';
import { getOffscreenPages, subscribeOffscreenPages } from '../../state/offscreenAgentPages';
import { loadTopicWindowStore } from './topicBrowserWindowLazy';

const RemoteBrowserPanel = lazy(() => import('./RemoteBrowserPanel').then((m) => ({ default: m.RemoteBrowserPanel })));

export function OffscreenAgentPages() {
  const pages = useSyncExternalStore(subscribeOffscreenPages, getOffscreenPages, getOffscreenPages);
  if (!pages.length) return null;
  const update = (topicId: string, contextId: string, patch: { url?: string; title?: string }) => {
    void loadTopicWindowStore().then((s) => s.topicBrowserWindow.updateSheet(topicId, contextId, patch));
  };
  return (
    <div style={{ display: 'none' }} aria-hidden="true" data-testid="offscreen-agent-pages">
      {pages.map((p) => (
        <Suspense key={p.contextId} fallback={null}>
          <RemoteBrowserPanel
            contextId={p.contextId}
            initialUrl={p.url || undefined}
            isVisible={false}
            onUrlChange={(url) => update(p.topicId, p.contextId, { url })}
            onTitleChange={(title) => update(p.topicId, p.contextId, { title })}
          />
        </Suspense>
      ))}
    </div>
  );
}
