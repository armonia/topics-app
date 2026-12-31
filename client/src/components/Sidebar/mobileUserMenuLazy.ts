/**
 * THE PHONE'S USER MENU, LOADED WHEN IT CAN BE ASKED FOR: on the desktop it
 * hangs off the user card (`profileMenuLazy`), and a static import here would
 * put it in the entry of every session that never draws it.
 *
 * `lazyWarm`, NOT `React.lazy`, for the reason written in `profileMenuLazy`: a
 * warmed module renders in the same pass as its parent, and the phone specs
 * measure this sheet's geometry on open. `App` warms it once the phone layout
 * is up and on the first touch of the title.
 */
import { retryingChunk } from '@/lib/chunkReloadGuard';
import { lazyWarm, warm } from '@/lib/lazyWarm';

// Destructured on purpose: a bare `import()` is opaque to knip.
const load = retryingChunk('MobileUserMenu', async () => {
  const { MobileUserMenu: Body } = await import('./MobileUserMenu');
  return { MobileUserMenu: Body };
});

export const MobileUserMenu = lazyWarm(load, (m) => m.MobileUserMenu);

let prefetched = false;

export function prefetchMobileUserMenu(): void {
  if (prefetched) return;
  prefetched = true;
  warm(load).catch(() => { prefetched = false; });
}
