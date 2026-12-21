import { useEffect } from 'react';
import { openHome, type SettingHome } from '../lib/openHome';

/** The homes a link may open. Anything else in `?home=` is ignored. */
const LINKABLE: readonly SettingHome[] = ['connections'];

/**
 * A push or a link can carry `?home=connections`: the app opens that panel once
 * it is mounted and removes the parameter, so a reload does not reopen it.
 */
export function useOpenHomeFromUrl(): void {
  useEffect(() => {
    const url = new URL(window.location.href);
    const home = url.searchParams.get('home') as SettingHome | null;
    if (!home || !LINKABLE.includes(home)) return;
    url.searchParams.delete('home');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    // The panel host listens only after its own mount.
    // Not cleared on unmount: a strict-mode remount finds the parameter already gone.
    window.setTimeout(() => openHome(home), 800);
  }, []);
}
