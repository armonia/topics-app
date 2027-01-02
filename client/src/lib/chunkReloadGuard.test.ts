/**
 * A lazy chunk that fails to load is reported, never swallowed; a chunk that
 * loaded and threw is a bug, not a stale bundle; and a part the network dropped
 * is asked for again inside the promise its caller holds.
 *
 * @covers BUNDLE-TOAST-02, BUNDLE-TOAST-03
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { BUNDLE_STALE_EVENT } from './devBundleReload';
import { CHUNK_FAILURE_REASON, CHUNK_RECOVERED_EVENT, initChunkReloadGuard, isChunkUnreachable, onNetworkBack, probePart, refetchChunks, reportLoadFailure, retryingChunk, retryingNamed, throughDoor, type ChunkFate } from './chunkReloadGuard';
import { filesAsked, relinked, staticImports } from './freshModule';
import { warm } from './lazyWarm';
import { dispatchLifecycle } from './wsFrameBus';

// The message WebKit gives a dynamic import that 404s (measured in Playwright
// WebKit, 2026-09-29), and the one Chromium gives.
const WEBKIT_404 = new TypeError('Importing a module script failed.');
const CHROMIUM_404 = new TypeError('Failed to fetch dynamically imported module: https://h/assets/X-abc.js');

/** A file of the bundle: the others are next to it. */
const FROM = 'https://h/assets/index-abc.js';

type Globals = Record<string, unknown>;
const g = globalThis as unknown as Globals;
let saved: Globals;
let reasons: (string | undefined)[];
let logged: unknown[][];
const originalConsoleError = console.error;

/** A document holding these `<link rel="modulepreload">` hrefs, nothing else. */
function docWith(hrefs: string[]): ParentNode {
  return {
    querySelectorAll: (selector: string) =>
      (selector === 'link[rel="modulepreload"]' ? hrefs.map((href) => ({ href })) : []),
  } as unknown as ParentNode;
}

beforeEach(() => {
  saved = { window: g.window, document: g.document };
  reasons = [];
  logged = [];
  const target = new EventTarget();
  target.addEventListener(BUNDLE_STALE_EVENT, (event) => {
    reasons.push((event as CustomEvent<{ reason?: string }>).detail?.reason);
  });
  g.window = Object.assign(target, { location: { href: 'https://h/' } });
  g.document = docWith([]);
  console.error = (...args: unknown[]) => { logged.push(args); };
});

afterEach(() => {
  // Removed, not set to undefined: a key left behind still answers `in`.
  if (saved.window === undefined) delete g.window;
  else g.window = saved.window;
  if (saved.document === undefined) delete g.document;
  else g.document = saved.document;
  console.error = originalConsoleError;
});

describe('reportLoadFailure', () => {
  test('a chunk that did not load raises the reload prompt, marked as a chunk failure', () => {
    expect(reportLoadFailure(WEBKIT_404)).toBe(true);
    expect(reportLoadFailure(CHROMIUM_404)).toBe(true);
    expect(reasons).toEqual([CHUNK_FAILURE_REASON, CHUNK_FAILURE_REASON]);
    expect(logged).toEqual([]);
  });

  test('a chunk that loaded and threw is logged, and no reload is offered as a cure', () => {
    const bug = new TypeError('undefined is not an object (evaluating \'x.y\')');
    expect(reportLoadFailure(bug)).toBe(false);
    expect(reasons).toEqual([]);
    expect(logged.length).toBe(1);
    expect(logged[0]).toContain(bug);
  });
});

/** The event Vite's preload helper dispatches, `payload` = what rejected. */
function preloadError(payload: unknown): Event {
  return Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload });
}

describe('initChunkReloadGuard: vite:preloadError', () => {
  // Vite fires it for ANY rejection of the wrapped import, including a chunk
  // that arrived and threw while evaluating. Only a chunk that did not arrive
  // is an old build.
  test('a chunk that did not arrive raises the prompt, one that threw does not', () => {
    const stop = initChunkReloadGuard();
    try {
      const w = g.window as EventTarget;
      w.dispatchEvent(preloadError(new Error('adv-eval-boom')));
      w.dispatchEvent(preloadError(new TypeError("undefined is not an object (evaluating 'x.y')")));
      expect(reasons).toEqual([]);
      w.dispatchEvent(preloadError(WEBKIT_404));
      w.dispatchEvent(preloadError(new Error('Unable to preload CSS for https://h/assets/Menu-abc.css')));
      expect(reasons).toEqual([CHUNK_FAILURE_REASON, CHUNK_FAILURE_REASON]);
    } finally {
      stop();
    }
  });
});

describe('warm', () => {
  test('a failed load is reported even when the caller swallows the rejection', async () => {
    const load = () => Promise.reject(WEBKIT_404);
    await warm(load).catch(() => {});
    // The report runs on warm's own chain, one microtask behind the caller's.
    await Promise.resolve();
    expect(reasons).toEqual([CHUNK_FAILURE_REASON]);
  });
});

describe('throughDoor', () => {
  const NO_WAIT = [0, 0, 0, 0];
  const serverDown = async (): Promise<ChunkFate> => 'away';
  const notArrived = () => Promise.reject(new TypeError(WEBKIT_404.message));
  let recovered: number;
  beforeEach(() => {
    recovered = 0;
    (g.window as EventTarget).addEventListener(CHUNK_RECOVERED_EVENT, () => { recovered += 1; });
  });

  test('a part that arrives is handed over as it is, and nothing is asked again', async () => {
    const part = { value: 1 };
    let tries = 0;
    await expect(throughDoor(async () => part, notArrived, FROM, NO_WAIT, async () => { tries += 1; return part; })).resolves.toBe(part);
    expect([tries, recovered]).toEqual([0, 0]);
  });

  test('a part that failed while the server restarted loads once it is back, inside the same promise', async () => {
    let tries = 0;
    const again = async () => {
      tries += 1;
      // The server is still down: each failed import is a NEW error object.
      if (tries < 3) throw new TypeError(WEBKIT_404.message);
      return { value: 7 };
    };
    await expect(throughDoor(notArrived, notArrived, FROM, NO_WAIT, again, serverDown)).resolves.toEqual({ value: 7 });
    expect(tries).toBe(3);
    // The prompt raised for another part can go: this one is back.
    expect(recovered).toBe(1);
  });

  // A stylesheet that failed is asked for again by Vite, at its next run of the whole import.
  test('each try runs the import as Vite does, and only then the file under another URL', async () => {
    let runs = 0;
    const load = async () => { runs += 1; if (runs < 3) throw new Error('Unable to preload CSS for https://h/assets/Menu-abc.css'); return { value: 2 }; };
    await expect(throughDoor(load, notArrived, FROM, NO_WAIT, undefined, serverDown)).resolves.toEqual({ value: 2 });
    expect(runs).toBe(3);
  });

  test('a part that loaded and threw is not asked for again', async () => {
    const bug = new Error('boom inside the part');
    let tries = 0;
    await expect(throughDoor(() => Promise.reject(bug), notArrived, FROM, NO_WAIT, async () => { tries += 1; return {}; })).rejects.toBe(bug);
    expect(tries).toBe(0);
  });

  test('a part that never comes back reaches its error boundary when the waits run out', async () => {
    let tries = 0;
    await expect(throughDoor(notArrived, notArrived, FROM, [0, 0], async () => { tries += 1; throw CHROMIUM_404; }, serverDown)).rejects.toBe(CHROMIUM_404);
    expect([tries, recovered]).toEqual([3, 0]);
  });

  test('the server says the part does not exist: no waiting, and it is an old build', async () => {
    let tries = 0;
    const gone = throughDoor(notArrived, notArrived, FROM, [60_000], async () => { tries += 1; throw new TypeError(WEBKIT_404.message); }, async () => 'gone');
    await expect(gone).rejects.toThrow(WEBKIT_404.message);
    expect(tries).toBe(1);
  });
});

describe('throughDoor: the network', () => {
  const cutOff = () => Promise.reject(CHROMIUM_404);
  const failing = (n: number) => {
    let tries = 0;
    return { tries: () => tries, again: async () => { tries += 1; if (tries <= n) throw new TypeError(CHROMIUM_404.message); return { value: tries }; } };
  };

  // `net::ERR_NETWORK_CHANGED`: the server answers at once, and the chunk is there.
  test('the server has the part and the import failed: it is asked for again', async () => {
    await expect(throughDoor(cutOff, cutOff, FROM, [0, 0, 0, 0], failing(3).again, async () => 'here')).resolves.toEqual({ value: 4 });
    expect(reasons).toEqual([]);
  });

  test('when the waits run out with nobody answering, the failure is the network, and no old build is announced', async () => {
    const error = await throughDoor(cutOff, cutOff, FROM, [0], failing(9).again, async () => 'away').catch((e: unknown) => e);
    expect(isChunkUnreachable(error)).toBe(true);
    expect(reportLoadFailure(error)).toBe(true);
    expect(reasons).toEqual([]);
    const gone = await throughDoor(cutOff, cutOff, FROM, [0], failing(9).again, async () => 'gone').catch((e: unknown) => e);
    expect(isChunkUnreachable(gone)).toBe(false);
  });

  test('the network coming back cuts the wait short', async () => {
    const cut = failing(1);
    const loading = throughDoor(cutOff, cutOff, FROM, [60_000], cut.again, async () => 'away');
    while (cut.tries() < 1) await Promise.resolve();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    (g.window as EventTarget).dispatchEvent(new Event('online'));
    await expect(loading).resolves.toEqual({ value: 2 });
  });

  // A server or a modem down with the wifi on: the browser never says `online`.
  test('the link with the server opening again cuts the wait short, and says nothing after the stop', async () => {
    const cut = failing(1);
    const loading = throughDoor(cutOff, cutOff, FROM, [60_000], cut.again, async () => 'away');
    while (cut.tries() < 1) await Promise.resolve();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    dispatchLifecycle('close');
    expect(cut.tries()).toBe(1);
    dispatchLifecycle('open');
    await expect(loading).resolves.toEqual({ value: 2 });

    let heard = 0;
    const stop = onNetworkBack(() => { heard += 1; });
    dispatchLifecycle('open');
    stop();
    dispatchLifecycle('open');
    expect(heard).toBe(1);
  });

  // The signal used to be heard only between two tries.
  test('the network coming back during the last try starts the tries again', async () => {
    let tries = 0;
    await expect(throughDoor(cutOff, cutOff, FROM, [], async () => {
      tries += 1;
      if (tries > 1) return { value: tries };
      (g.window as EventTarget).dispatchEvent(new Event('online'));
      throw new TypeError(CHROMIUM_404.message);
    }, async () => 'away')).resolves.toEqual({ value: 2 });
  });

  test('Vite announcing the failure raises no prompt while the part is on its way', async () => {
    const stop = initChunkReloadGuard();
    try {
      const w = g.window as EventTarget;
      await throughDoor(() => { w.dispatchEvent(preloadError(CHROMIUM_404)); return cutOff(); }, cutOff, FROM, [0], failing(1).again, async () => 'here');
      expect(reasons).toEqual([]);
      w.dispatchEvent(preloadError(CHROMIUM_404));
      expect(reasons).toEqual([CHUNK_FAILURE_REASON]);
    } finally {
      stop();
    }
  });
});

describe('retryingChunk', () => {
  test('two callers share one load, and later ones the module it brought', async () => {
    let loads = 0;
    const load = retryingChunk('Chat', async () => { loads += 1; return { value: loads }; });
    const [a, b] = await Promise.all([load(), load()]);
    expect(a).toBe(b);
    expect(await load()).toBe(a);
    expect(loads).toBe(1);
  });

  test('a load that failed is forgotten, and the next press asks again', async () => {
    let loads = 0;
    const load = retryingChunk('Chat', async () => { loads += 1; if (loads === 1) throw CHROMIUM_404; return { value: loads }; });
    await expect(load()).rejects.toBe(CHROMIUM_404);
    await expect(load()).resolves.toEqual({ value: 2 });
  });
});

describe('probePart', () => {
  const answers = async (reply: () => Response | Promise<Response>) => {
    const real = globalThis.fetch;
    const asked: [string, string | undefined][] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => { asked.push([url, init?.method]); return reply(); }) as typeof fetch;
    try {
      return { fate: await probePart(() => import(`./Chat-abc.js` as string), FROM), asked };
    } finally {
      globalThis.fetch = real;
    }
  };

  test('asks for the chunk itself, without downloading it', async () => {
    const { fate, asked } = await answers(() => new Response(null, { headers: { 'content-type': 'text/javascript' } }));
    expect(fate).toBe('here');
    expect(asked).toEqual([['https://h/assets/Chat-abc.js', 'HEAD']]);
  });

  test('a 404, or the app\'s own page in its place, is a chunk that is gone', async () => {
    expect((await answers(() => new Response(null, { status: 404 }))).fate).toBe('gone');
    expect((await answers(() => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }))).fate).toBe('gone');
  });

  test('no answer, or a proxy with nobody behind it, is the network', async () => {
    expect((await answers(() => { throw new TypeError('Load failed'); })).fate).toBe('away');
    expect((await answers(() => new Response(null, { status: 502 }))).fate).toBe('away');
  });
});

describe('freshModule: a copy of a chunk linked to the files that work', () => {
  const SOURCE = 'const d=["assets/Row-aaa.js"];import{a as b}from"./react-vendor-x1.js";import"./side-x2.js";export{c}from\'./deep-x3.js\';const L=()=>import(`./Late-x4.js`);';

  test('it needs its static imports, not what it loads later', () => {
    expect(staticImports(SOURCE)).toEqual(['react-vendor-x1.js', 'side-x2.js', 'deep-x3.js']);
  });

  test('the files an import asks for are read in its own words', () => {
    const words = 'async()=>{let{Row:e}=await import(`./Row-aaa.js`).then(e=>e.t);return{Row:e}}';
    expect(filesAsked({ toString: () => words } as never)).toEqual(['Row-aaa.js']);
  });

  test('every sibling is named by its new address, and nothing else changes', () => {
    expect(relinked(SOURCE, (f) => (f === 'side-x2.js' ? 'blob:1' : `https://h/assets/${f}`))).toBe(
      'const d=["assets/Row-aaa.js"];import{a as b}from"https://h/assets/react-vendor-x1.js";import"blob:1";export{c}from\'https://h/assets/deep-x3.js\';const L=()=>import(`https://h/assets/Late-x4.js`);',
    );
  });
});

describe('retryingNamed', () => {
  test('hands React.lazy the named export, not the bare module', async () => {
    const Banner = () => null;
    expect((await retryingNamed('Banner', async () => ({ Banner }), 'Banner')()).default).toBe(Banner);
  });
});

describe('refetchChunks', () => {
  test('asks again for every preloaded chunk, once', async () => {
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      asked.push(url);
      return new Response('');
    }) as typeof fetch;
    try {
      await refetchChunks(docWith(['https://h/assets/A-1.js', 'https://h/assets/B-2.js', 'https://h/assets/A-1.js']));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(asked).toEqual(['https://h/assets/A-1.js', 'https://h/assets/B-2.js']);
  });
});
