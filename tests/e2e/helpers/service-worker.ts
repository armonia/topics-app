import type { Page } from '@playwright/test';

/**
 * Waits, on the page that registered it, until the service worker is active for good.
 * `navigator.serviceWorker.ready` answers already while the worker is still
 * `activating`, and a WebKit page reloaded in that window sees `activating` for the
 * rest of its life, with the worker up and answering. So: wait here, then reload.
 */
export async function serviceWorkerActivated(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const worker = (await navigator.serviceWorker.ready).active!;
    await new Promise<void>((done) => {
      const check = () => { if (worker.state === 'activated') done(); };
      worker.addEventListener('statechange', check);
      check();
    });
  });
}
