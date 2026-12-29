/**
 * A page nobody watches and nobody drives stops running until somebody asks for
 * it again: two animated pages left open by agents took 136% of a CPU and
 * stalled the server for seconds. @covers BROWSER-REST-01
 */

export const PAGE_REST_AFTER_MS = 30_000;
export const PAGE_REST_SWEEP_MS = 5_000;

export type PageLifecycle = "frozen" | "active";

export interface PageRestDeps {
  list: () => { id: string; lastActivity: number; watched: boolean }[];
  setState: (id: string, state: PageLifecycle) => Promise<void>;
  afterMs?: number;
}

export interface PageRest {
  /** Freeze what has been left alone long enough, thaw what is watched again. */
  sweep(now?: number): Promise<void>;
  /** Resolves once the page runs again; immediate for one that never stopped. */
  wake(id: string): Promise<void>;
  forget(id: string): void;
}

export function createPageRest(deps: PageRestDeps): PageRest {
  const frozen = new Set<string>();
  /** One queue per page: a thaw must never overtake the freeze before it. */
  const queues = new Map<string, Promise<void>>();

  function send(id: string, state: PageLifecycle): Promise<void> {
    const next = (queues.get(id) ?? Promise.resolve())
      .then(() => deps.setState(id, state))
      // An engine that refuses the command keeps its page running, as before.
      .catch(() => { frozen.delete(id); });
    queues.set(id, next);
    return next;
  }

  function wake(id: string): Promise<void> {
    return frozen.delete(id) ? send(id, "active") : (queues.get(id) ?? Promise.resolve());
  }

  return {
    wake,
    async sweep(now = Date.now()) {
      const after = deps.afterMs ?? PAGE_REST_AFTER_MS;
      await Promise.all(deps.list().map((page) => {
        if (page.watched || now - page.lastActivity < after) return wake(page.id);
        if (frozen.has(page.id)) return undefined;
        frozen.add(page.id);
        return send(page.id, "frozen");
      }));
    },
    forget(id) {
      frozen.delete(id);
      queues.delete(id);
    },
  };
}

/** The calls that need the page running, and count as somebody using it. */
const DRIVES_THE_PAGE = [
  "getTargetId", "getOrCreate", "navigate", "goBack", "goForward", "reload", "click", "clickSelector",
  "fillSelector", "type", "keypress", "scroll", "hover", "screenshot", "accessibilitySnapshot", "evaluate",
  "fetchResource", "resize", "startScreencast", "dispatchInput", "describeFocusedField", "enableDomMode",
  "extractIndexedElements", "captureAnnotatedScreenshot", "resolveElementAtPoint", "describeElementAtPoint",
  "forgetSite", "siteDataRecords",
];
/** These run in the page to read its storage, but are not use: thaw only. */
const ONLY_THAWS = ["flushStorageState", "saveCookies", "loadCookies", "destroyContext"];

/** How long a page is left alone and how often that is checked (tests shorten both). */
export interface PageRestTiming { afterMs: number; sweepMs: number }

export interface RestablePage {
  lastActivity: number;
  page: unknown;
  context: { newCDPSession: (page: never) => Promise<unknown> };
}

type Call = (id: string, ...rest: unknown[]) => Promise<unknown>;

/** Wraps the browser service, so no caller has to know a page can be frozen. */
export function restUnwatchedPages<T extends RestablePage>(
  service: object,
  contexts: Map<string, T>,
  touch: (entry: T) => void,
  watched: (id: string) => boolean,
  timing?: PageRestTiming,
): void {
  const inUse = new Map<string, number>();
  const rest = createPageRest({
    afterMs: timing?.afterMs,
    list: () => [...contexts].map(([id, entry]) => ({ id, lastActivity: entry.lastActivity, watched: inUse.has(id) || watched(id) })),
    setState: async (id, state) => {
      const entry = contexts.get(id);
      if (!entry) return;
      const session = await entry.context.newCDPSession(entry.page as never) as {
        send: (method: string, params: object) => Promise<unknown>;
        detach: () => Promise<void>;
      };
      try {
        await session.send("Page.setWebLifecycleState", { state });
        // Freezing hides the page and the thaw alone does not show it again.
        if (state === "active") await session.send("Page.bringToFront", {});
      }
      finally { await session.detach().catch(() => {}); }
    },
  });
  const timer = setInterval(() => { void rest.sweep(); }, timing?.sweepMs ?? PAGE_REST_SWEEP_MS);

  const calls = service as Record<string, Call>;
  for (const name of DRIVES_THE_PAGE) {
    const run = calls[name]!.bind(service);
    calls[name] = async (id, ...args) => {
      inUse.set(id, (inUse.get(id) ?? 0) + 1);
      try {
        await rest.wake(id);
        return await run(id, ...args);
      } finally {
        const left = inUse.get(id)! - 1;
        if (left) inUse.set(id, left);
        else inUse.delete(id);
        const entry = contexts.get(id);
        if (entry) touch(entry);
      }
    };
  }
  for (const name of ONLY_THAWS) {
    const run = calls[name]!.bind(service);
    calls[name] = async (id, ...args) => {
      await rest.wake(id);
      try { return await run(id, ...args); }
      finally { if (name === "destroyContext") rest.forget(id); }
    };
  }
  const close = (service as { close: () => Promise<void> }).close.bind(service);
  (service as { close: () => Promise<void> }).close = async () => { clearInterval(timer); await close(); };
}