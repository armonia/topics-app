/**
 * Opening a row of the history. A page an agent opened and still shows is gone
 * to, not loaded again; any other one opens in the tab the person is in, with the
 * person's own sign-ins.
 */
import { lastPageOf } from '../state/browserSiteHistory';
import { focusBrowserContextLive } from './focusBrowserContext';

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
