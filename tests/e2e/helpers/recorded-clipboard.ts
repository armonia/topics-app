/** What the page copies, read back without the system clipboard: no engine asks a permission. */
import type { Page } from "@playwright/test";

/** A clipboard that remembers what it was given (`window.__copied`). */
export async function recordClipboard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const store: string[] = [];
    (window as unknown as { __copied: string[] }).__copied = store;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => { store.push(text); } },
    });
  });
}

export function copied(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
}
