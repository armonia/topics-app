/**
 * The new-tab page travels in its own chunk: it is not part of the first paint
 * of the app. It is fetched as soon as the app is idle, so by the time a tab is
 * opened it is here and draws in the same frame, with no fallback in between
 * (`React.lazy` suspends once even over a module already loaded).
 */
import type { NewTabPage } from '../components/Browser/NewTabPage';
import type { FieldOver } from '../components/Shared/FieldOver';

let page: typeof NewTabPage | null = null;
let over: typeof FieldOver | null = null;
let loading: Promise<void> | null = null;

export function loadedNewTabPage(): typeof NewTabPage | null {
  return page;
}

async function load(): Promise<void> {
  try {
    const { NewTabPage } = await import('../components/Browser/NewTabPage');
    page = NewTabPage;
    const { FieldOver } = await import('../components/Shared/FieldOver');
    over = FieldOver;
  } catch (e) {
    // Asked again next time: the failure is of this attempt, not of the page.
    loading = null;
    throw e;
  }
}

/** The same field over the page, in the same fetch. */
export function loadedFieldOver(): typeof FieldOver | null {
  return over;
}

export function loadNewTabPage(): Promise<void> {
  loading ??= load();
  return loading;
}
