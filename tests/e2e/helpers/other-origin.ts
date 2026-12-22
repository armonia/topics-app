/**
 * The page as the desktop shell has it: its own origin answers no media route,
 * as `tauri://localhost` does not, and the proxy address is answered from the
 * TEST server. A picture asked with a relative address stays broken here.
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { fakeTauriShell, SHELL_PROXY_HOST } from "./fake-tauri-shell";
import { E2E_BASE } from "./test-server";

export async function pageOffTheServer(page: Page): Promise<void> {
  await fakeTauriShell(page, () => (cmd: string) => (cmd === "person_key_status" ? { state: "ok", remedy: null, managed: false } : null));
  const media = (url: URL) => /^\/(media|api\/media|uploads)(\/|$)/.test(url.pathname);
  await page.route((url) => url.host !== SHELL_PROXY_HOST && media(url), (route) => route.abort());
  await page.route((url) => url.host === SHELL_PROXY_HOST && media(url), async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({ response: await page.request.get(`${E2E_BASE}${url.pathname}${url.search}`, { ignoreHTTPSErrors: true }) });
  });
}

/** The picture is decoded and on screen, not a broken square. */
export const expectPainted = async (image: Locator) => {
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
};
