import { BUNDLE_STALE_EVENT, holdBundleReload } from './devBundleReload';
import { apiFetch } from './shell/net';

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
    signalChunkFailure();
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
    const file = new URL(link.href, 'http://x').pathname.split('/').pop() ?? '';
    if (file.startsWith(`${chunkName}-`) && file.endsWith('.js')) return link.href;
  }
  return null;
}

/**
 * Import a chunk again after `cause` made the first import fail.
 *
 * WHY A NEW URL: WebKit (so the Tauri window too) remembers a failed module for
 * the life of the document. Measured 2026-09-29 in Playwright WebKit: after one
 * 404, a second `import()` of the same URL rejected at once with no request on
 * the wire, even with the file back. A chunk that failed once, during a server
 * restart or a network blip, stayed dead until a reload. The query string makes
 * it a different module for the loader; its own imports keep their URLs, so the
 * shared chunks are not duplicated. A failure that is not a chunk-load failure,
 * or a chunk with no known URL, rethrows `cause` untouched.
 */
export async function reimportChunk<M>(chunkName: string, cause: unknown): Promise<M> {
  const href = isChunkLoadError(cause) ? findChunkHref(document, chunkName) : null;
  if (!href) throw cause;
  const url = new URL(href, window.location.href);
  url.searchParams.set('retry', String(Date.now()));
  const module = (await import(/* @vite-ignore */ url.href)) as M;
  window.dispatchEvent(new CustomEvent(CHUNK_RECOVERED_EVENT));
  return module;
}

/**
 * How long a chunk that failed keeps being retried, in waits between tries:
 * ~15 s in all. Long enough to cover a server reload (shutdown + boot, a few
 * seconds on a loaded Mac), short enough that a chunk that is really gone
 * reaches its error boundary while someone is still looking.
 */
const CHUNK_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];

/**
 * True when the server answers HTTP at all, whatever the status. `/api/` is
 * outside the service worker (sw.js lets it through), so a thrown fetch means
 * the server itself is away, not a cached fallback. `apiFetch`, not `fetch`:
 * under Tauri a relative URL resolves against `tauri://localhost`.
 */
async function probeServer(): Promise<boolean> {
  try {
    await apiFetch('/api/version', { cache: 'no-store' });
    return true;
  } catch {
    return false;
  }
}

/**
 * `load`, plus the cure for a refresh that lands while the server restarts.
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
 * Waiting only makes sense while the server is away. When it answers and the
 * chunk still fails, the chunk is really gone (a rebuild under an open window):
 * the error goes to the pane's boundary at once instead of after ~15 s of
 * retries nobody can win.
 */
export function retryingChunk<M>(
  chunkName: string,
  load: () => Promise<M>,
  delays: readonly number[] = CHUNK_RETRY_DELAYS_MS,
  /** Test seam: Bun cannot produce WebKit's chunk-load failure on demand. */
  reimport: (chunkName: string, cause: unknown) => Promise<M> = reimportChunk,
  serverAnswers: () => Promise<boolean> = probeServer,
): () => Promise<M> {
  let firstFailure: unknown = null;
  return async () => {
    if (firstFailure === null) {
      try {
        return await load();
      } catch (error) {
        if (!isChunkLoadError(error)) throw error;
        firstFailure = error;
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await reimport(chunkName, firstFailure);
      } catch (error) {
        // `reimportChunk` rethrows the cause itself when there is no URL to
        // retry (dev server): waiting would not change that.
        if (error === firstFailure || !isChunkLoadError(error) || attempt >= delays.length) throw error;
        if (await serverAnswers()) throw error;
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
    }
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
  serverAnswers?: () => Promise<boolean>,
): () => Promise<{ default: M[K] }> {
  const module = retryingChunk(chunkName, load, delays, reimport, serverAnswers);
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
  const onPreloadError = (event: Event) => {
    if (isChunkLoadError((event as Event & { payload?: unknown }).payload)) signalStale();
  };

  // Belt: uncaught errors and unhandled rejections whose message matches a
  // dynamic-import failure (covers browsers/paths that don't emit
  // vite:preloadError, e.g. a rejected import awaited outside React.lazy).
  const onError = (e: ErrorEvent) => {
    if (isChunkLoadError(e.error ?? e.message)) signalStale();
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    if (isChunkLoadError(e.reason)) signalStale();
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
