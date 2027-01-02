import { BUNDLE_STALE_EVENT, holdBundleReload } from './devBundleReload';
import { exportsOf, importFresh } from './freshModule';
import { trackRetry } from './slowLoad';
import { subscribeLifecycle } from './wsFrameBus';

/**
 * Chunk-load error guard — the reactive safety net beside devBundleReload's
 * proactive rev check.
 *
 * When the built bundle is rebuilt under a live window (a concurrent session
 * editing the repo in dev, or a production deploy landing while the tab is
 * open), a lazy `import()` for a pane/panel resolves to a hashed chunk name
 * that no longer exists on the server. Vite surfaces this as a `vite:preloadError`
 * and the promise rejects with "Failed to fetch dynamically imported module" /
 * "Importing a module script failed" — which otherwise dies in the pane's
 * ErrorBoundary as a dead "Panel error".
 *
 * We intercept those signatures and fire `BUNDLE_STALE_EVENT` so the same
 * DevBundleToast "Ricarica" prompt appears — the tab never breaks silently.
 * We never auto-reload here either; the user (or the ErrorBoundary's reload
 * button) decides.
 */
// "Unable to preload CSS" is Vite's own rejection for a stylesheet of the chunk
// that did not arrive: the same stale bundle, one file type over.
const CHUNK_ERROR_RX =
  /(Importing a module script failed|Unable to preload CSS|Failed to fetch dynamically imported module|error loading dynamically imported module|dynamically imported module|ChunkLoadError|Loading chunk [\d]+ failed)/i;

/** True when an error/message looks like a stale-bundle dynamic-import failure. */
export function isChunkLoadError(input: unknown): boolean {
  const msg =
    typeof input === 'string'
      ? input
      : ((input as { message?: string; name?: string })?.message ?? '') +
        ' ' +
        ((input as { name?: string })?.name ?? '');
  return CHUNK_ERROR_RX.test(msg);
}

/** Why the reload prompt is up: a chunk of THIS window failed to load. */
export const CHUNK_FAILURE_REASON = 'chunk';

/**
 * Ask the network again for every chunk this document asked for, before it
 * reloads. In the app, WebKit still rejects, after a reload, the `import()` of
 * a chunk that failed before it, and sends no request: «Ricarica» brought back
 * a panel that stayed broken (measured in CI, Playwright WebKit). A plain
 * `fetch` of the same URLs first cures it, and costs nothing for the chunks the
 * HTTP cache already holds. The list is Vite's preload links: the failed chunk
 * and its static imports are all there, and which of them failed is not
 * something WebKit says.
 */
export async function refetchChunks(root: ParentNode = document): Promise<void> {
  const links = [...root.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')];
  await Promise.allSettled(
    [...new Set(links.map((l) => l.href))].map((href) => fetch(href).then((r) => r.arrayBuffer())),
  );
}

/** Raise the reload prompt for a chunk of this window that failed to load. */
export function signalChunkFailure(): void {
  holdBundleReload(refetchChunks);
  window.dispatchEvent(new CustomEvent(BUNDLE_STALE_EVENT, { detail: { reason: CHUNK_FAILURE_REASON } }));
}

/**
 * A chunk that had failed loaded under its fresh URL (`reimportChunk`): the
 * part of the app it carries is back, so a prompt raised for a failed chunk no
 * longer says anything true. Another chunk still missing raises it again on
 * its own next use.
 */
export const CHUNK_RECOVERED_EVENT = 'topics:chunk-recovered';

/**
 * The catch of every lazy load that is not awaited by a component: `warm`, the
 * hover prefetches, the idle warm-ups.
 *
 * Those catches used to be `() => {}`, and a chunk that 404s there is exactly
 * the window left behind by a rebuild: nothing on screen said so, the control
 * that needed the chunk simply did not open. A chunk-load failure now raises
 * the reload prompt; any other rejection (the chunk arrived and threw while
 * evaluating) is a real bug, not a stale bundle, so it is logged and no reload
 * is offered as a cure. Returns whether it was a chunk-load failure.
 */
export function reportLoadFailure(error: unknown): boolean {
  if (isChunkLoadError(error)) {
    // With no network the window is not on an old build: whatever needs the
    // chunk says so itself, and tries again.
    if (!isChunkUnreachable(error)) signalChunkFailure();
    return true;
  }
  console.error('[lazy] a chunk loaded but failed to evaluate', error);
  return false;
}

/**
 * The URL of a lazy chunk, read from the `<link rel="modulepreload">` Vite's
 * preload helper puts in the document before it imports the chunk (the chunk is
 * in its own dependency list). `null` when there is none: the dev server, or a
 * chunk never asked for.
 */
export function findChunkHref(root: ParentNode, chunkName: string): string | null {
  for (const link of root.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')) {
    if (isFileOf(chunkName, link.href)) return link.href;
  }
  return null;
}

function isFileOf(chunkName: string, url: string): boolean {
  const file = new URL(url, 'http://x').pathname.split('/').pop() ?? '';
  return file.startsWith(`${chunkName}-`) && file.endsWith('.js');
}

/** `findChunkHref`, or the address the browser itself asked for: Vite puts no link for a chunk that imports nothing. */
function askedHref(chunkName: string): string | null {
  return findChunkHref(document, chunkName) ?? performance.getEntriesByType('resource').find((e) => isFileOf(chunkName, e.name))?.name ?? null;
}

/**
 * The stylesheet of a chunk, asked for again when it is what failed: the retry
 * imports the script alone, and the terminal came back with no styles.
 */
function reloadStyles(cause: unknown): Promise<void> {
  const href = /Unable to preload CSS for (\S+)/.exec((cause as Error).message)?.[1];
  if (!href) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `${href}?retry=${Date.now()}`;
    link.onload = () => resolve();
    link.onerror = () => { link.remove(); reject(new Error(`Unable to preload CSS for ${href}`)); };
    document.head.appendChild(link);
  });
}

/**
 * Import a chunk again after `cause` made the first import fail.
 *
 * UNDER A URL THAT WORKS: a browser remembers a failed module for the life of
 * the document, and answers a second `import()` of the same URL with the same
 * failure and no request on the wire. A chunk that failed once, during a server
 * restart or a network blip, stayed dead until a reload; so did one whose
 * SHARED file had failed. `importFresh` finds the files that still load and
 * brings back the others. A failure that is not a chunk-load failure, or a
 * chunk with no known URL, rethrows `cause` untouched.
 */
export async function reimportChunk<M>(chunkName: string, cause: unknown): Promise<M> {
  const href = isChunkLoadError(cause) ? askedHref(chunkName) : null;
  if (!href) throw cause;
  await reloadStyles(cause);
  const module = exportsOf(await importFresh(new URL(href, window.location.href).href, isChunkLoadError), chunkName) as M;
  window.dispatchEvent(new CustomEvent(CHUNK_RECOVERED_EVENT));
  return module;
}

/**
 * How long a chunk that failed keeps being retried, in waits between tries: at
 * once, then ~15 s in all. Long enough to cover a server reload (shutdown +
 * boot, a few seconds on a loaded Mac) and a phone passing from wifi to mobile
 * data; the browser's `online` event cuts the wait in progress short.
 */
const CHUNK_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];

/** No try starts after this long. The service worker holds each request ~7 s
 *  before it gives up (sw.js), which would stretch the waits past a minute. */
const CHUNK_RETRY_BUDGET_MS = 20_000;

/** What became of a chunk that did not load: the server says it does not exist,
 *  the server has it, or nobody answers. */
export type ChunkFate = 'gone' | 'here' | 'away';

/** A probe that hangs is a network that is not there. */
const PROBE_TIMEOUT_MS = 3_000;

/**
 * Ask for the failed chunk itself: the browser's error has the same text for a
 * 404 and for a dropped connection, so the text cannot tell them apart. That
 * the SERVER answers is not enough either: after `net::ERR_NETWORK_CHANGED` it
 * answers at once and the chunk is there, and giving up on that answer put the
 * error page up on 3 openings of 60.
 *
 * HEAD, not GET: nothing is downloaded, and the service worker, which holds a
 * GET under `/assets/` for ~7 s, lets it through. A page in place of a script
 * is a host that answers its shell for a file it does not have.
 */
export async function probeChunk(chunkName: string): Promise<ChunkFate> {
  const href = askedHref(chunkName);
  if (!href) return 'here';
  try {
    const res = await fetch(href, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (res.status === 404 || res.status === 410 || res.headers.get('content-type')?.includes('text/html')) return 'gone';
    // A tunnel or a proxy with nobody behind it.
    return res.status >= 502 && res.status <= 504 ? 'away' : 'here';
  } catch {
    return 'away';
  }
}

/**
 * Calls `back` when the network is there again: the browser says so, another part loaded, or the link with the server
 * opened. The last one is the only sign of a server or a modem that was down with the wifi on, where the browser never
 * went offline. Returns the stop.
 */
export function onNetworkBack(back: () => void): () => void {
  const offLink = subscribeLifecycle((event) => { if (event === 'open') back(); });
  window.addEventListener('online', back);
  window.addEventListener(CHUNK_RECOVERED_EVENT, back);
  return () => {
    offLink();
    window.removeEventListener('online', back);
    window.removeEventListener(CHUNK_RECOVERED_EVENT, back);
  };
}

/**
 * Hears the network come back for as long as a chunk is being retried, tries included: a signal that came during the
 * last try was lost, and the pane stayed on «No connection» with the network there.
 */
function watchNetwork() {
  let back = false;
  let wake = () => {};
  const stop = onNetworkBack(() => { back = true; wake(); });
  return {
    /** Whether it came back since the last time this was asked. */
    cameBack(): boolean {
      const said = back;
      back = false;
      return said;
    },
    /** `ms`, or less if it comes back first. */
    wait: (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => { clearTimeout(timer); resolve(); };
    }),
    stop,
  };
}

/** The failures nobody answered for: the network, not an old build. */
const unreachable = new WeakSet<object>();

/** True for the failure of a chunk given up on because nobody answered. */
export function isChunkUnreachable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && unreachable.has(error);
}

/** Loads whose failure is being handled right now (`retryingChunk`). */
let retrying = 0;

/**
 * `load`, plus the cure for a network that drops, changes or restarts under it.
 *
 * Measured 13/10 (`tests/e2e/terminal-refresh-survives.spec.ts`): the page came
 * back with its Claude Code tabs, but the terminal chunk had failed on the
 * dead port, and the pane stayed blank under "a part of the app did not load"
 * until a second manual refresh. The import is now retried under a fresh URL
 * (`reimportChunk`, because WebKit remembers the failure) with growing waits,
 * INSIDE the promise `React.lazy` holds: the pane shows its fallback and then
 * its body, with no refresh. Once the plain import failed, every later call
 * goes straight to the fresh URL (see `modelListLazy.ts` for why).
 *
 * A chunk the server says it does not have (a rebuild under an open window)
 * goes to the pane's boundary at once: no wait brings it back.
 *
 * One load at a time, and one module once it is in: each fresh URL is a module
 * of its own, so two callers retrying apart would hold two copies of its state.
 */
export function retryingChunk<M>(
  chunkName: string,
  load: () => Promise<M>,
  delays: readonly number[] = CHUNK_RETRY_DELAYS_MS,
  /** Test seam: Bun cannot produce WebKit's chunk-load failure on demand. */
  reimport: (chunkName: string, cause: unknown) => Promise<M> = reimportChunk,
  probe: (chunkName: string) => Promise<ChunkFate> = probeChunk,
): () => Promise<M> {
  let firstFailure: unknown = null;
  let current: Promise<M> | null = null;
  const run = async (): Promise<M> => {
    if (firstFailure === null) {
      try {
        return await load();
      } catch (error) {
        if (!isChunkLoadError(error)) throw error;
        firstFailure = error;
      }
    }
    const network = watchNetwork();
    const ended = trackRetry();
    try {
      return await retry(firstFailure, network);
    } finally {
      ended();
      network.stop();
    }
  };
  const retry = async (cause: unknown, network: ReturnType<typeof watchNetwork>): Promise<M> => {
    let started = Date.now();
    for (let attempt = 0; ; attempt++) {
      network.cameBack();
      try {
        return await reimport(chunkName, cause);
      } catch (error) {
        // `reimportChunk` rethrows the cause itself when there is no URL to
        // retry (dev server): waiting would not change that.
        if (error === cause || !isChunkLoadError(error)) throw error;
        const fate = await probe(chunkName);
        if (fate === 'gone') throw error;
        if (network.cameBack()) {
          attempt = -1;
          started = Date.now();
          continue;
        }
        if (attempt >= delays.length || Date.now() - started > CHUNK_RETRY_BUDGET_MS) {
          if (fate === 'away') unreachable.add(error as object);
          throw error;
        }
        await network.wait(delays[attempt]!);
      }
    }
  };
  return () => {
    if (!current) {
      retrying += 1;
      current = run().finally(() => { retrying -= 1; });
      // A failure is forgotten: the next call tries again.
      current.catch(() => { current = null; });
    }
    return current;
  };
}

/**
 * `retryingChunk` for a `React.lazy` of a NAMED export. The retry imports the
 * chunk file itself, past whatever `load` does to the module, so the export is
 * picked here: picked inside `load`, the retried path handed `lazy` a module
 * with no `default` and the whole page fell with React error #306.
 */
export function retryingNamed<M, K extends keyof M>(
  chunkName: string,
  load: () => Promise<M>,
  name: K,
  delays?: readonly number[],
  reimport?: (chunkName: string, cause: unknown) => Promise<M>,
  probe?: (chunkName: string) => Promise<ChunkFate>,
): () => Promise<{ default: M[K] }> {
  const module = retryingChunk(chunkName, load, delays, reimport, probe);
  return async () => ({ default: (await module())[name] });
}

export function initChunkReloadGuard(): () => void {
  const signalStale = signalChunkFailure;

  // Vite's dedicated hook — fired on the window when a preloaded/dynamic chunk
  // fails. Not preventing default keeps the normal rejection flowing to any
  // ErrorBoundary too.
  //
  // FILTERED ON THE PAYLOAD: Vite's preload helper wraps the import itself,
  // `baseModule().catch(handlePreloadError)`, so the event also fires for a
  // chunk that ARRIVED and threw while evaluating. That is a bug in the chunk,
  // and a reload prompt announcing an old build would be a false diagnosis
  // (measured 2026-09-29 in Playwright WebKit: a 200 chunk whose body throws
  // raised "this window is on an old build", 4 runs out of 4).
  //
  // AND SILENT WHILE A LOAD IS BEING RETRIED: Vite announces the first failure,
  // and a reload prompt that comes and goes with a wifi change tells the person
  // something false. If the retries fail, whoever asked for the chunk reports it.
  const onPreloadError = (event: Event) => {
    if (retrying === 0 && isChunkLoadError((event as Event & { payload?: unknown }).payload)) signalStale();
  };

  // Belt: uncaught errors and unhandled rejections whose message matches a
  // dynamic-import failure (covers browsers/paths that don't emit
  // vite:preloadError, e.g. a rejected import awaited outside React.lazy).
  const onError = (e: ErrorEvent) => {
    if (isChunkLoadError(e.error ?? e.message)) signalStale();
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    if (isChunkLoadError(e.reason) && !isChunkUnreachable(e.reason)) signalStale();
  };

  window.addEventListener('vite:preloadError', onPreloadError);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  return () => {
    window.removeEventListener('vite:preloadError', onPreloadError);
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}
