/**
 * A page nobody watches and nobody drives stops running until somebody asks for
 * it again: two animated pages left open by agents took 136% of a CPU and
 * stalled the server for seconds. @covers BROWSER-REST-01
 */

export const PAGE_REST_AFTER_MS = 30_000;
export const PAGE_REST_SWEEP_MS = 5_000;

export type PageRestState = "resting" | "running";

/**
 * Holds the page's animation frames until it is released. Chromium's own freeze
 * (`Page.setWebLifecycleState`) does nothing on a headless page, which stays
 * visible, and a debugger pause blocks screenshots and storage saves. Timers keep
 * running. The twin of `HOLD_FRAMES` in native/server-browser/src/page.rs.
 */
export const HOLD_FRAMES = `(()=>{if(window.__topicsRelease)return;const real=window.requestAnimationFrame,cancel=window.cancelAnimationFrame,held=new Map();let next=-1;window.requestAnimationFrame=(cb)=>{held.set(next,cb);return next--};window.cancelAnimationFrame=(id)=>{if(!held.delete(id))cancel.call(window,id)};window.__topicsRelease=()=>{window.requestAnimationFrame=real;window.cancelAnimationFrame=cancel;delete window.__topicsRelease;for(const cb of held.values())real.call(window,cb)}})()`;
export const RELEASE_FRAMES = "window.__topicsRelease?.()";

export interface PageRestDeps {
  list: () => { id: string; lastActivity: number; watched: boolean }[];
  setState: (id: string, state: PageRestState) => Promise<void>;
  afterMs?: number;
}

export interface PageRest {
  /** Rest what has been left alone long enough, wake what is watched again. */
  sweep(now?: number): Promise<void>;
  /** Resolves once the page runs again; immediate for one that never stopped. */
  wake(id: string): Promise<void>;
  forget(id: string): void;
}

export function createPageRest(deps: PageRestDeps): PageRest {
  const resting = new Set<string>();
  /** One queue per page: a wake must never overtake the rest before it. */
  const queues = new Map<string, Promise<void>>();

  function send(id: string, state: PageRestState): Promise<void> {
    const next = (queues.get(id) ?? Promise.resolve())
      .then(() => deps.setState(id, state))
      // An engine that refuses the command keeps its page running, as before.
      .catch(() => { resting.delete(id); });
    queues.set(id, next);
    return next;
  }

  function wake(id: string): Promise<void> {
    return resting.delete(id) ? send(id, "running") : (queues.get(id) ?? Promise.resolve());
  }

  return {
    wake,
    async sweep(now = Date.now()) {
      const after = deps.afterMs ?? PAGE_REST_AFTER_MS;
      await Promise.all(deps.list().map((page) => {
        if (page.watched || now - page.lastActivity < after) return wake(page.id);
        // Sent at every sweep: a page that reloaded itself has a new document.
        resting.add(page.id);
        return send(page.id, "resting");
      }));
    },
    forget(id) {
      resting.delete(id);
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
/** These run in the page to read its storage, but are not use: wake only. */
const ONLY_WAKES = ["flushStorageState", "saveCookies", "loadCookies", "destroyContext"];

/** How long a page is left alone and how often that is checked (tests shorten both). */
export interface PageRestTiming { afterMs: number; sweepMs: number }

export interface RestablePage {
  lastActivity: number;
  page: unknown;
  context: { newCDPSession: (page: never) => Promise<unknown> };
}

type Call = (id: string, ...rest: unknown[]) => Promise<unknown>;

interface RestSession {
  send: (method: string, params: object) => Promise<unknown>;
  detach: () => Promise<void>;
}

/** Wraps the browser service, so no caller has to know a page can be resting. */
export function restUnwatchedPages<T extends RestablePage>(
  service: object,
  contexts: Map<string, T>,
  touch: (entry: T) => void,
  watched: (id: string) => boolean,
  timing?: PageRestTiming,
): void {
  const inUse = new Map<string, number>();
  // Attached while the page rests: a detach would undo the animation rate.
  const sessions = new Map<string, { entry: T; session: Promise<RestSession> }>();

  async function attach(entry: T): Promise<RestSession> {
    const session = await entry.context.newCDPSession(entry.page as never) as RestSession;
    await session.send("Animation.enable", {});
    return session;
  }

  const rest = createPageRest({
    afterMs: timing?.afterMs,
    list: () => [...contexts].map(([id, entry]) => ({ id, lastActivity: entry.lastActivity, watched: inUse.has(id) || watched(id) })),
    setState: async (id, state) => {
      const entry = contexts.get(id);
      if (!entry) return;
      let held = sessions.get(id);
      // A context rebuilt under the same id has a page of its own.
      if (held?.entry !== entry) {
        held = { entry, session: attach(entry) };
        sessions.set(id, held);
      }
      try {
        const session = await held.session;
        const resting = state === "resting";
        await session.send("Animation.setPlaybackRate", { playbackRate: resting ? 0 : 1 });
        await session.send("Runtime.evaluate", { expression: resting ? HOLD_FRAMES : RELEASE_FRAMES });
        if (resting) return;
        sessions.delete(id);
        await session.detach().catch(() => {});
      } catch (err) {
        sessions.delete(id);
        throw err;
      }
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
  for (const name of ONLY_WAKES) {
    const run = calls[name]!.bind(service);
    calls[name] = async (id, ...args) => {
      await rest.wake(id);
      try { return await run(id, ...args); }
      finally { if (name === "destroyContext") { rest.forget(id); sessions.delete(id); } }
    };
  }
  const close = (service as { close: () => Promise<void> }).close.bind(service);
  (service as { close: () => Promise<void> }).close = async () => { clearInterval(timer); await close(); };
}