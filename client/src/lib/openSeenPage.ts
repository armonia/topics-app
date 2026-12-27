/**
 * Opening a row of the history. A page an agent opened and still shows is gone
 * to, not loaded again; any other one opens in the tab the person is in, with the
 * person's own sign-ins.
 */
import { lastPageOf } from '../state/browserSiteHistory';
import { focusBrowserContextLive } from './focusBrowserContext';
import { timeAgo } from './timeAgo';

export async function openSeenPage(
  page: { url: string; agent?: string },
  go: { here: (url: string) => void; there: () => void },
  focus: typeof focusBrowserContextLive = focusBrowserContextLive,
): Promise<void> {
  const { url, agent } = page;
  if (agent && lastPageOf(agent) === url) {
    const found = await focus({ contextId: agent, topicId: agent, reopen: false }).catch(() => 'none');
    if (found !== 'none') { go.there(); return; }
  }
  go.here(url);
}

/** When a page was seen, and by whom when it was not the person. */
export function seenWhen(tr: (key: string, vars?: Record<string, string | number>) => string, at: number, agent?: string): string {
  return tr(agent ? 'newTab.seen.byAgent' : 'newTab.seen.when', { when: timeAgo(at) });
}
