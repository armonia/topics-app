/**
 * At the page ceiling the browser service closes one page nobody would miss
 * instead of refusing the new one. This module decides which.
 */

export interface PageLimitOptions {
  /** How long a page must have been left alone before the ceiling may close it. */
  evictIdleMs?: number;
  /** Is any viewer attached to this context? Such a page is never closed. */
  isWatched?: (contextId: string) => boolean;
}

interface LimitedContext {
  engine?: "default" | "chromium";
  lastActivity: number;
  page: { frames(): { evaluate(script: string): Promise<unknown> }[] };
}

// Runs in the page: a field somebody changed and has not sent.
const HAS_UNSENT_TEXT = `(() => [...document.querySelectorAll('input,textarea')].some((e) =>
    !['hidden','submit','button','checkbox','radio','file','reset','image'].includes(e.type) && e.value !== e.defaultValue)
  || [...document.querySelectorAll('[contenteditable=""],[contenteditable="true"]')].some((e) => e.textContent.trim() !== ''))()`;

export function createPageLimit(
  { evictIdleMs = 10 * 60 * 1000, isWatched }: PageLimitOptions,
  service: {
    contexts: Map<string, LimitedContext>;
    isStreaming: (contextId: string) => boolean;
    destroy: (contextId: string) => Promise<unknown>;
  },
) {
  // Pages an agent is driving right now: never closed to make room.
  const agentDriven = new Set<string>();

  return {
    setDriven(contextId: string, driven: boolean): void {
      if (driven) agentDriven.add(contextId);
      else agentDriven.delete(contextId);
    },

    /**
     * Close the page left alone longest: no viewer, no stream, no agent, idle
     * for a while and nothing typed in it. Any doubt keeps it open. Its cookies
     * and last url are saved by the destroy, so it can come back.
     */
    async evictOne(): Promise<boolean> {
      const now = Date.now();
      const idle = [...service.contexts.entries()]
        .filter(([id, e]) => e.engine !== "chromium" && !service.isStreaming(id) && !agentDriven.has(id)
          && !isWatched?.(id) && now - e.lastActivity > evictIdleMs)
        .sort((a, b) => a[1].lastActivity - b[1].lastActivity);
      for (const [id, entry] of idle) {
        try {
          const typed = await Promise.all(entry.page.frames().map((f) => f.evaluate(HAS_UNSENT_TEXT)));
          if (typed.some(Boolean)) continue;
        } catch { continue; }
        console.log(`[BrowserService] Page ceiling: closing unused context ${id}`);
        await service.destroy(id);
        return true;
      }
      return false;
    },
  };
}
