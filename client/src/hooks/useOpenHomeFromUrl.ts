import { useEffect } from 'react';
import { isPanelHome, openHome, type SettingHome } from '../lib/openHome';

/**
 * A push or a link can carry `?home=connections`, and a panel's own «Ricarica»
 * carries the panel it was in: the app opens it once it is mounted and removes
 * the parameter, so a later reload does not reopen it. Only the panels may be
 * named; anything else in `?home=` is ignored.
 */
export function useOpenHomeFromUrl(): void {
  useEffect(() => {
    const url = new URL(window.location.href);
    const home = url.searchParams.get('home') as SettingHome | null;
    if (!home || !isPanelHome(home)) return;
    url.searchParams.delete('home');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    // The panel host listens only after its own mount.
    // Not cleared on unmount: a strict-mode remount finds the parameter already gone.
    window.setTimeout(() => openHome(home), 800);
  }, []);
}
