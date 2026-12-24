/**
 * The new-tab page travels in its own chunk: it is not part of the first paint
 * of the app. It is fetched as soon as the app is idle, so by the time a tab is
 * opened it is here and draws in the same frame, with no fallback in between
 * (`React.lazy` suspends once even over a module already loaded).
 */
import type { NewTabPage } from '../components/Browser/NewTabPage';

let page: typeof NewTabPage | null = null;
let loading: Promise<void> | null = null;

export function loadedNewTabPage(): typeof NewTabPage | null {
  return page;
}

export function loadNewTabPage(): Promise<void> {
  loading ??= import('../components/Browser/NewTabPage').then(
    (m) => { page = m.NewTabPage; },
    (e: unknown) => { loading = null; throw e; },
  );
  return loading;
}
