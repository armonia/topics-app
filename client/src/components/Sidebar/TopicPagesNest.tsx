/**
 * The pages in a chat's browser window, under that chat's row: counted in a chip
 * like its sub-agents and cards, listed with them once opened (TOPIC-BROWSER-06).
 */
import { Globe } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { openTopicInApp } from '@/lib/deepLinkEntry';
import { tryHostname } from '@/lib/path-utils';
import { COLUMN_GAP, ROW_H, ROW_INSET, ROW_STEP, SIDEBAR_INDENT_STEP } from '@/lib/selectionStyles';
import { cn } from '@/lib/utils';
import { Button } from '../../ui/primitives/Button';
import { loadTopicWindowStore } from '../Browser/topicBrowserWindowLazy';
import type { TopicPage } from '../../state/topicBrowserPages';
import { RowCountChip } from './RowCountChip';

export interface TopicPagesChipState {
  pages: readonly TopicPage[];
  open: boolean;
  onToggle: () => void;
}

export function TopicPagesChip({ state, onFill }: { state: TopicPagesChipState; onFill: boolean }) {
  const tr = useT();
  const { pages, open, onToggle } = state;
  return (
    <RowCountChip
      icon={Globe}
      count={pages.length}
      label={pages.length === 1 ? tr('sidebar.pages.one') : tr('sidebar.pages.many', { n: pages.length })}
      open={open}
      onToggle={onToggle}
      onFill={onFill}
      testId="topic-pages-chip"
    />
  );
}

/** The chat comes to the front with that page as the sheet of its window. */
async function openPage(topicId: string, contextId: string): Promise<void> {
  openTopicInApp({ topicId });
  const store = await loadTopicWindowStore();
  await store.ensureTopicWindowLoaded(topicId);
  store.topicBrowserWindow.open(topicId, { contextId });
}

// The same dense ghost button as the card rows (`TopicCardRows`).
const NEST_BUTTON = '!h-full !font-normal !justify-start min-w-0';
const BUTTON_PAD = 8;

export function TopicPageRows({ pages, depth, topicId }: { pages: readonly TopicPage[]; depth: number; topicId: string }) {
  return (
    <>
      {pages.map((p) => {
        const label = p.title || tryHostname(p.url) || p.url;
        return (
          <div
            key={p.contextId}
            data-testid="topic-page-row"
            data-context-id={p.contextId}
            title={p.url}
            className={`nested-card-row flex min-w-0 ${ROW_STEP} ${ROW_H}`}
            style={{ marginInline: `var(--row-base-end, ${ROW_INSET}px)`, paddingLeft: `calc(var(--row-base, ${ROW_INSET}px) - var(--row-base-end, ${ROW_INSET}px) + var(--row-px, ${BUTTON_PAD}px) + ${depth * SIDEBAR_INDENT_STEP - BUTTON_PAD}px)` }}
          >
            <Button variant="ghost" size="sm" onClick={() => void openPage(topicId, p.contextId)} className={cn(NEST_BUTTON, 'flex-1 !shrink')}>
              <span className="flex min-w-0 items-center" style={{ gap: COLUMN_GAP }}>
                <Globe size={12} aria-hidden="true" className="flex-shrink-0" />
                <span className="truncate">{label}</span>
              </span>
            </Button>
          </div>
        );
      })}
    </>
  );
}
