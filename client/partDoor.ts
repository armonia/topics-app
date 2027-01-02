import path from 'path';
import type { Plugin } from 'vite';

/**
 * Every `import()` of the built app goes through one door, which asks
 * again for a part the network dropped (`throughDoor`, BUNDLE-TOAST-03).
 *
 * Vite already wraps each of them in one function of its own, and the door goes
 * around that function: there is no list of parts to keep, and no way to write
 * one without it. Parts used to opt in by name, in 52 places for the 193 imports
 * of the bundle: one connection cut while «Delete chat» was on its way, and the
 * app announced a new version that was not there.
 *
 * A Vite that writes that function differently stops the build: an app without
 * the door looks the same until the first bad network.
 *
 * The `lazy` of React goes with it: it keeps its first failure for the life of
 * the page, and a part given up on with no network would stay lost once the
 * network is back (`lazyPart.ts`).
 *
 * Hung in both builds people run: the app, and the demo on the site, which is the
 * same app served from another folder.
 */
export function partDoor(): Plugin[] {
  const VITE_WRAPPER = 'export const __vitePreload = ';
  const own = (file: string) => JSON.stringify(path.resolve(__dirname, 'src/lib', file));
  const src = path.resolve(__dirname, 'src') + path.sep;
  let hung = false;
  return [{
    name: 'topics-part-door',
    apply: 'build',
    transform: {
      filter: { id: /^\0vite\/preload-helper\.js$/ },
      handler(code) {
        if (code.split(VITE_WRAPPER).length !== 2) this.error('topics-part-door: Vite writes its preload helper in another way, the door has nothing to hang on');
        hung = true;
        return {
          code: `import { throughDoor } from ${own('chunkReloadGuard.ts')};\n${code.replace(VITE_WRAPPER, 'const vitePreload = ')}\nexport const __vitePreload = (ask, deps, importer) => throughDoor(() => vitePreload(ask, deps, importer), ask, import.meta.url);\n`,
          map: null,
        };
      },
    },
    generateBundle() {
      if (!hung) this.error('topics-part-door: no import() of the app went through the door');
    },
  }, {
    name: 'topics-part-renewed',
    apply: 'build',
    enforce: 'pre',
    transform: {
      // `lazyWarm` is what the renewed one is made of: it keeps React's.
      filter: { id: { include: /\.tsx?$/, exclude: /[\\/]lib[\\/]lazyWarm\.tsx$/ }, code: /\blazy\b/ },
      handler(code, id) {
        if (!path.resolve(id).startsWith(src)) return null;
        const renewed = code.replace(/(\bimport\s*(?:\w+\s*,\s*)?\{[^}]*?)\blazy\b\s*,?([^}]*\}\s*from\s*(['"])react\3)/, (_, before: string, after: string) =>
          `${before}${after}; import { lazy } from ${own('lazyPart.ts')}`);
        return renewed === code ? null : { code: renewed, map: null };
      },
    },
  }];
}
