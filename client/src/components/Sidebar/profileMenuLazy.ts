/**
 * THE PROFILE MENU, LOADED WHEN SOMEBODY ASKS FOR IT.
 *
 * It is the content of a popover that opens on a click of the user card, so
 * nothing of it is on screen at first paint; as a static import it sat in the
 * eager entry together with the people list and the row styles behind it
 * (measured 2026-09-06: 9.7 KB raw of the entry chunk, paid by every session,
 * including the ones that never open the card). The account panel at its top
 * travels in this same chunk: it used to be a `React.lazy` chunk of its own,
 * and that one committed a frame after the menu, one row short.
 *
 * `lazyWarm`, NOT `React.lazy`: the card asks for the chunk on hover and on
 * focus, and a warm `lazyWarm` renders in the same pass as its parent, with no
 * fallback frame in between. Eight E2E specs measure this menu's geometry
 * (sheet height on mobile, tooltips, the perf panel behind it), and a menu
 * that commits empty and fills in a frame later is a menu whose height those
 * specs read too early.
 *
 * WHY A MODULE OF ITS OWN: a file that exports both components and plain
 * functions loses fast refresh (`react-refresh/only-export-components`), and
 * the menu is a component file.
 */
import { retryingChunk } from '@/lib/chunkReloadGuard';
import { lazyWarm, warm } from '@/lib/lazyWarm';

// Destructured on purpose, not `() => import('./ProfileMenu')`: knip reads a
// bare `import()` as opaque and every export of the module counts as used, so
// a dead export in ProfileMenu.tsx would go blind (`check:deadcode-blindspots`).
const loadProfileMenu = retryingChunk('ProfileMenu', async () => {
  const { ProfileMenu: Body } = await import('./ProfileMenu');
  return { ProfileMenu: Body };
});

export const ProfileMenu = lazyWarm(loadProfileMenu, (m) => m.ProfileMenu);

/** The week's quota, asked on the hover: the menu opens with its figure. */
async function warmFigures(): Promise<void> {
  const { refreshWeekUse } = await import('@/state/weekUse');
  await refreshWeekUse();
}

/** The menu alone, warmed while the app is idle: a touch or a shortcut never announces itself with a hover. */
export function warmProfileMenu(): void {
  warm(loadProfileMenu).catch(() => { /* asked again on the hover, and by the open */ });
}

let figuresAsked = false;

/** The pointer is coming: the menu, if it is not warm yet, and the week's figure. */
export function prefetchProfileMenu(): void {
  warmProfileMenu();
  if (figuresAsked) return;
  figuresAsked = true;
  void warmFigures().catch(() => { /* the menu asks again when it opens */ });
}
