/**
 * The pages in a chat's browser window, under that chat's row: counted in a chip
 * like its sub-agents and cards, listed with them once opened (TOPIC-BROWSER-06).
 */
import { Globe } from 'lucide-react';
import { openTopicInApp } from '@/lib/deepLinkEntry';
import { tryHostname } from '@/lib/path-utils';
import { useT } from '../../hooks/useT';
import { NestedRow } from './NestedRow';
import { loadTopicWindowStore } from '../Browser/topicBrowserWindowLazy';
import type { TopicPage } from '../../state/topicBrowserPages';

export interface TopicPagesChipState {
  /** Its own, listed under it. */
  pages: readonly TopicPage[];
  /** Its own and those of the chats nested under it. */
  total: number;
  open: boolean;
  onToggle: () => void;
}

/** The chat comes to the front with that page as the sheet of its window. */
async function openPage(topicId: string, contextId: string): Promise<void> {
  openTopicInApp({ topicId });
  const store = await loadTopicWindowStore();
  await store.ensureTopicWindowLoaded(topicId);
  store.topicBrowserWindow.open(topicId, { contextId });
}

export function TopicPageRows({ pages, depth, topicId }: { pages: readonly TopicPage[]; depth: number; topicId: string }) {
  const tr = useT();
  return (
    <>
      {pages.map((p) => {
        const label = p.title || tryHostname(p.url) || p.url;
        return (
          <NestedRow
            key={p.contextId}
            icon={Globe}
            name={label}
            title={p.url}
            depth={depth}
            onOpen={() => void openPage(topicId, p.contextId)}
            openLabel={tr('objectMenu.open')}
            linkOf={() => p.url}
            data-testid="topic-page-row"
            data-context-id={p.contextId}
          />
        );
      })}
    </>
  );
}
