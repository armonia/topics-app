/**
 * THE «+» MENU'S LIVE TERMINALS, LOADED AFTER THE BOOT.
 *
 * As a static import they put the whole level machinery (`SubmenuItem`, the
 * safe triangle, the narrow-window frame) in the eager entry, paid at every
 * start for a row one menu draws. `lazyWarm`, not `React.lazy`: warm, the row is
 * there in the same pass as the menu, which must not grow after it opened.
 */
import { lazyWarm, warm } from '../../lib/lazyWarm';

// Destructured on purpose: a bare `import()` is opaque to knip.
const loadLiveTerminals = async () => {
  const { LiveTerminalsLevel: Level } = await import('./LiveTerminalsLevel');
  return { LiveTerminalsLevel: Level };
};

export const LiveTerminalsLevel = lazyWarm(loadLiveTerminals, (m) => m.LiveTerminalsLevel);

export function prefetchLiveTerminals(): void {
  warm(loadLiveTerminals).catch(() => {});
}
