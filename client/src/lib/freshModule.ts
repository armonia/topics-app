/**
 * A MODULE THAT FAILED ONCE, UNDER A URL THIS DOCUMENT CAN STILL LOAD.
 *
 * A browser remembers a module it could not fetch for the life of the document:
 * every later import of that URL fails at once, with no request. It holds for a
 * chunk and for each file the chunk imports, on Chromium as on WebKit. Measured
 * 31/12 in Playwright: with every file of the chat cut once, 119 of 125 were
 * never asked for again, and importing the chat's chunk under a fresh URL failed
 * for ever, because the files it imports keep their own.
 *
 * So the failure is followed down to the files: one that still loads is used as
 * it is, one that does not is fetched and imported from a copy whose imports
 * point at what works. A file whose original failed never ran, so its copy is
 * the only one there is, and `usable` hands the same to every chunk after it:
 * no module, and no state in it, exists twice.
 *
 * It holds because of how the bundle is built: no import cycles between chunks,
 * and no `import.meta` outside the entry (`chunk-network-drop.spec.ts` cuts them
 * all and opens the chat).
 */

/** A file of the bundle named in another one: `"./Name-hash.js"`, in any quotes. */
const SIBLING = /(["'`])\.\/([\w.-]+\.js)\1/g;
const STATIC_IMPORT = /\b(?:from|import)\s*(["'])\.\/([\w.-]+\.js)\1/g;

/** The bundle files `source` cannot run without. */
export function staticImports(source: string): string[] {
  return [...new Set([...source.matchAll(STATIC_IMPORT)].map((m) => m[2]!))];
}

/** `source` with every sibling file named by the URL `to` gives it: a copy has no folder of its own. */
export function relinked(source: string, to: (file: string) => string): string {
  return source.replace(SIBLING, (_, quote: string, file: string) => `${quote}${to(file)}${quote}`);
}

/**
 * The module as its source file wrote it, out of a chunk imported by hand.
 *
 * A chunk other chunks also import has short export names (`t`, `n`), and the
 * bundler rewrites `import('./X')` into `import('./X-hash.js').then((m) => m.t)`,
 * where `t` holds the module with its real names. An import of the file itself
 * skips that step: the browser pane came back from a retry as `undefined`, and
 * the pane fell. The chunk is named after its file, and the file after what it
 * exports; one that is not (a store) is the only whole module in its chunk.
 */
export function exportsOf(module: Record<string, unknown>, chunkName: string): Record<string, unknown> {
  if (chunkName in module || 'default' in module) return module;
  const whole = Object.values(module).filter((v): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && (v as { [Symbol.toStringTag]?: string })[Symbol.toStringTag] === 'Module');
  return whole.find((m) => chunkName in m) ?? (whole.length === 1 ? whole[0]! : module);
}

/** File URL to the URL that works in this document, for each one asked for again. */
const usable = new Map<string, Promise<string>>();

const load = (url: string): Promise<Record<string, unknown>> => import(/* @vite-ignore */ url);

async function findUsable(url: string, isMissing: (error: unknown) => boolean): Promise<string> {
  const loads = async (candidate: string): Promise<boolean> => {
    try {
      await load(candidate);
      return true;
    } catch (error) {
      // It arrived and threw: a bug of the module, not a file that is missing.
      if (!isMissing(error)) throw error;
      return false;
    }
  };
  if (await loads(url)) return url;
  // Enough when only this file is remembered as failed, and it keeps its name.
  const renamed = `${url}?retry=${Date.now()}`;
  if (await loads(renamed)) return renamed;
  const missing = () => new TypeError(`Failed to fetch dynamically imported module: ${url}`);
  const source = await fetch(url).then((r) => (r.ok ? r.text() : Promise.reject(missing())), () => { throw missing(); });
  const at = (file: string) => new URL(file, url).href;
  const links = new Map(await Promise.all(staticImports(source).map(async (file) => [file, await usableUrl(at(file), isMissing)] as const)));
  const copy = URL.createObjectURL(new Blob([relinked(source, (file) => links.get(file) ?? at(file)), `\n//# sourceURL=${url}`], { type: 'text/javascript' }));
  await load(copy);
  return copy;
}

function usableUrl(url: string, isMissing: (error: unknown) => boolean): Promise<string> {
  let found = usable.get(url);
  if (!found) {
    found = findUsable(url, isMissing);
    usable.set(url, found);
    // The network is still away: the next try starts again from here.
    found.catch(() => { usable.delete(url); });
  }
  return found;
}

/** Import `url` again after it, or a file it imports, failed. `isMissing` tells a file that did not arrive from one that threw. */
export async function importFresh(url: string, isMissing: (error: unknown) => boolean): Promise<Record<string, unknown>> {
  return load(await usableUrl(url, isMissing));
}
