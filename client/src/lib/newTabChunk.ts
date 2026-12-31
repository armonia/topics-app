/**
 * The new-tab page travels in its own chunk: it is not part of the first paint
 * of the app. It is fetched once the app has drawn (`app/useAppBootstrap`), so
 * a tab opened after that draws it in the same frame (`React.lazy` suspends once
 * even over a module already loaded). A tab opened before that has the field
 * alone, and hands over what was typed (`components/Browser/NewTabWaiting`).
 */
import type { NewTabPage } from '../components/Browser/NewTabPage';
import type { FieldOver } from '../components/Shared/FieldOver';
import { retryingChunk } from './chunkReloadGuard';

const importPage = retryingChunk('NewTabPage', async () => {
  const { NewTabPage } = await import('../components/Browser/NewTabPage');
  return { NewTabPage };
});
const importOver = retryingChunk('FieldOver', async () => {
  const { FieldOver } = await import('../components/Shared/FieldOver');
  return { FieldOver };
});

let page: typeof NewTabPage | null = null;
let over: typeof FieldOver | null = null;
let loading: Promise<void> | null = null;
let failure: unknown = null;

export function loadedNewTabPage(): typeof NewTabPage | null {
  return page;
}

export function newTabPageFailure(): unknown {
  return failure ?? new Error('the new tab has not loaded');
}

async function load(): Promise<void> {
  try {
    const { NewTabPage } = await importPage();
    page = NewTabPage;
    const { FieldOver } = await importOver();
    over = FieldOver;
  } catch (e) {
    // Asked again next time: the failure is of this attempt, not of the page.
    loading = null;
    failure = e;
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
