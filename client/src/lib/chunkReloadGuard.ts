import { BUNDLE_STALE_EVENT, holdBundleReload } from './devBundleReload';
import { askAgain, filesAsked } from './freshModule';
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
 * A chunk that had failed loaded after all (`throughDoor`): the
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
export async function probePart(ask: () => unknown, from: string): Promise<ChunkFate> {
  const [file] = filesAsked(ask);
  if (!file) return 'here';
  try {
    const res = await fetch(new URL(file, from).href, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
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

/** Loads on their way right now, first try included: a failure of theirs is being handled. */
let onTheWay = 0;

/**
 * One more try: the import as Vite runs it, which asks again for a stylesheet
 * that failed, then the file itself under a URL that works. The browser answers
 * the first from memory, with no request, when it is the file that failed.
 */
async function loadAgain<M>(load: () => Promise<M>, ask: () => Promise<M>, from: string): Promise<M> {
  try {
    return await load();
  } catch (error) {
    if (!isChunkLoadError(error) || /preload CSS/.test((error as Error).message)) throw error;
    return askAgain(ask, from, isChunkLoadError);
  }
}

/** `again` until it loads, or until the waits run out or the server says the part does not exist. */
async function retry<M>(again: () => Promise<M>, probe: () => Promise<ChunkFate>, delays: readonly number[]): Promise<M> {
  const network = watchNetwork();
  const ended = trackRetry();
  try {
    let started = Date.now();
    for (let attempt = 0; ; attempt++) {
      network.cameBack();
      try {
        return await again();
      } catch (error) {
        if (!isChunkLoadError(error)) throw error;
        const fate = await probe();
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
  } finally {
    ended();
    network.stop();
  }
}

/**
 * THE ONE DOOR OF EVERY PART LOADED ON DEMAND, with the cure for a network that
 * drops, changes or restarts under it. The build (`client/partDoor.ts`) hangs it
 * behind each `import()` of the built app, so a part written tomorrow goes
 * through it with nothing to remember. The dev server has no door: there is no
 * bundle there, and its own reload brings a module back.
 *
 * `load` is the import as Vite runs it, the stylesheets of the part and then
 * its file; `ask` is the import alone; `from` is where the bundle is, which the
 * demo on the site has in another folder. A failure is retried with growing waits
 * INSIDE the promise the caller holds: the pane keeps the loading state it had
 * and then shows its body, with no refresh. Measured 13/10
 * (`tests/e2e/terminal-refresh-survives.spec.ts`): the terminal chunk had
 * failed on the dead port of a restarting server, and the pane stayed blank
 * under "a part of the app did not load" until a second manual refresh.
 *
 * A part the server says it does not have (a rebuild under an open window) goes
 * to whoever asked for it at once: no wait brings it back.
 * @knipignore the build itself imports it, in the helper `partDoor` writes, where knip cannot look
 */
export async function throughDoor<M>(
  load: () => Promise<M>,
  ask: () => Promise<M>,
  from: string,
  delays: readonly number[] = CHUNK_RETRY_DELAYS_MS,
  /** Test seams: Bun cannot produce a browser's chunk-load failure on demand. */
  again: () => Promise<M> = () => loadAgain(load, ask, from),
  probe: () => Promise<ChunkFate> = () => probePart(ask, from),
): Promise<M> {
  onTheWay += 1;
  try {
    return await load();
  } catch (error) {
    if (!isChunkLoadError(error)) throw error;
    const part = await retry(again, probe, delays);
    window.dispatchEvent(new CustomEvent(CHUNK_RECOVERED_EVENT));
    return part;
  } finally {
    onTheWay -= 1;
  }
}

/**
 * One load for everyone who asks for the part, forgotten if it fails, so the
 * next press asks again. The retries are not here: every `import()` has them
 * (`throughDoor`). `_name` is what the callers say the part is; nothing reads it.
 */
export function retryingChunk<M>(_name: string, load: () => Promise<M>): () => Promise<M> {
  let current: Promise<M> | null = null;
  return () => {
    if (!current) {
      current = load();
      current.catch(() => { current = null; });
    }
    return current;
  };
}

/** `retryingChunk` for a `React.lazy` of a NAMED export. */
export function retryingNamed<M, K extends keyof M>(chunkName: string, load: () => Promise<M>, name: K): () => Promise<{ default: M[K] }> {
  const module = retryingChunk(chunkName, load);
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
  // AND SILENT WHILE A LOAD IS ON ITS WAY: Vite announces the first failure,
  // and a reload prompt that comes and goes with a wifi change tells the person
  // something false. If the retries fail, whoever asked for the chunk reports it.
  const onPreloadError = (event: Event) => {
    if (onTheWay === 0 && isChunkLoadError((event as Event & { payload?: unknown }).payload)) signalStale();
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
