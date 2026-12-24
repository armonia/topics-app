/**
 * The pages every chat's browser window holds, for surfaces that draw them
 * without opening the chat (the sidebar row). Small and eager on purpose: the
 * window store is a lazy chunk and reads one chat at a time, while the socket
 * snapshot leaves the `topic-browser:` rows out (TOPIC-BROWSER-06).
 *
 * Two feeds: one bulk read of the rows, and whatever the window store commits or
 * receives, which is newer and wins.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { TOPIC_BROWSER_KEY_PREFIX, topicIdFromKey } from './topicBrowserKey';
import { apiFetch } from '../lib/shell/net';

export interface TopicPage {
  contextId: string;
  url: string;
  title: string;
}

type Pages = ReadonlyMap<string, readonly TopicPage[]>;

let pages: Pages = new Map();
/** Chats the window store has spoken for: a bulk read never overrides them. */
const fromStore = new Set<string>();
const listeners = new Set<(topicId: string) => void>();

const same = (a: readonly TopicPage[] = [], b: readonly TopicPage[] = []): boolean =>
  a.length === b.length && a.every((p, i) => p.contextId === b[i]!.contextId && p.url === b[i]!.url && p.title === b[i]!.title);

function set(topicId: string, tabs: readonly TopicPage[]): void {
  if (same(pages.get(topicId), tabs)) return;
  const next = new Map(pages);
  if (tabs.length) next.set(topicId, tabs.map(({ contextId, url, title }) => ({ contextId, url, title })));
  else next.delete(topicId);
  pages = next;
  for (const listener of listeners) listener(topicId);
}

export function publishTopicPages(topicId: string, tabs: readonly TopicPage[]): void {
  fromStore.add(topicId);
  set(topicId, tabs);
}

export async function refreshTopicPages(): Promise<void> {
  let data: Record<string, unknown>;
  try {
    const res = await apiFetch(`/api/ui-state?prefix=${encodeURIComponent(TOPIC_BROWSER_KEY_PREFIX)}`);
    if (!res.ok) return;
    data = ((await res.json()) as { data?: Record<string, unknown> }).data ?? {};
  } catch {
    return;
  }
  const read = new Map<string, TopicPage[]>();
  for (const [key, value] of Object.entries(data)) {
    const topicId = topicIdFromKey(key);
    const tabs = (value as { tabs?: unknown } | null)?.tabs;
    if (!topicId || !Array.isArray(tabs)) continue;
    read.set(topicId, (tabs as Partial<TopicPage>[]).flatMap((t) => (typeof t?.contextId === 'string' && t.contextId
      ? [{ contextId: t.contextId, url: typeof t.url === 'string' ? t.url : '', title: typeof t.title === 'string' ? t.title : '' }]
      : [])));
  }
  for (const topicId of new Set([...pages.keys(), ...read.keys()])) {
    if (!fromStore.has(topicId)) set(topicId, read.get(topicId) ?? []);
  }
}

export function getTopicPages(): Pages {
  return pages;
}

/** The chat whose window holds this page, `preferTopicId` asked first. */
export function findTopicOfPage(contextId: string, preferTopicId?: string): string | null {
  const holds = (topicId: string) => !!pages.get(topicId)?.some((p) => p.contextId === contextId);
  if (preferTopicId && holds(preferTopicId)) return preferTopicId;
  return [...pages.keys()].find(holds) ?? null;
}

export function subscribeTopicPages(listener: (topicId: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Every chat's pages, read in bulk when first drawn and after a reconnection. */
export function useTopicPages(enabled: boolean): Pages {
  useEffect(() => {
    if (!enabled) return;
    void refreshTopicPages();
    let stop = (): void => {};
    let alive = true;
    void import('../lib/wsFrameBus').then(({ subscribeLifecycle }) => {
      if (alive) stop = subscribeLifecycle((event) => { if (event === 'open') void refreshTopicPages(); });
    });
    return () => { alive = false; stop(); };
  }, [enabled]);
  return useSyncExternalStore(subscribeTopicPages, getTopicPages, getTopicPages);
}
