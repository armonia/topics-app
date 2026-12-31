import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";

hermetic(test);

/**
 * The desktop shell says it cannot keep its server running (RUSTSRV-13). The
 * shell's side is in `desktop-tauri/src-tauri/src/server_supervisor/tests.rs`;
 * here it is faked at `__TAURI_INTERNALS__`, the one thing a browser lacks.
 */

/** Fakes the shell with one thing to say about its server; the page counts how often it was asked. */
const shellSays = (page: Parameters<typeof fakeTauriShell>[0], state: string) =>
  fakeTauriShell(page, (said: string) => {
    let pressed = false;
    return async (cmd: string) => {
      const seen = window as unknown as { noticeAsked?: number; retries?: number };
      if (cmd === "server_retry") {
        pressed = true;
        seen.retries = (seen.retries ?? 0) + 1;
        return true;
      }
      if (cmd !== "server_notice") throw new Error(`unmocked command: ${cmd}`);
      seen.noticeAsked = (seen.noticeAsked ?? 0) + 1;
      return pressed ? { state: null, retry: false } : { state: said, retry: said === "down" };
    };
  }, state);

/** Opens the box of the notice and returns it. */
async function openDetail(page: Parameters<typeof fakeTauriShell>[0]) {
  const detail = page.locator('[data-notice-detail="server"]');
  await expect(async () => {
    if (!(await detail.isVisible())) await page.getByTestId("system-notice").click({ timeout: 2_000 });
    await expect(detail).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  return detail;
}

test("a server that is down is said in the app, and Retry asks the shell again", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "RUSTSRV-13" });
  await shellSays(page, "down");
  await goToApp(page);

  const line = page.getByTestId("server-notice");
  await expect(line).toBeVisible({ timeout: 15_000 });
  await expect(line).toContainText(/cannot start its server|non riesce ad avviare/i);
  // The four widths the design-system gate asks for.
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    await openDetail(page);
    await page.screenshot({ path: `test-results/visual-proof/server-down-${width}.png` });
  }
  const detail = await openDetail(page);
  await detail.getByTestId("server-notice-retry").click();
  await expect(line).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { retries?: number }).retries)).toBe(1);
});

test("a closed notice stays closed when the window reloads", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "RUSTSRV-13" });
  await shellSays(page, "busy");
  await goToApp(page);

  const line = page.getByTestId("server-notice");
  await expect(line).toBeVisible({ timeout: 15_000 });
  const detail = await openDetail(page);
  await detail.getByRole("button", { name: /close|chiudi/i }).click();
  await expect(line).toHaveCount(0);

  await page.reload();
  // The reloaded page has asked twice: the first answer has been drawn.
  await page.waitForFunction(() => ((window as unknown as { noticeAsked?: number }).noticeAsked ?? 0) >= 2, undefined, { timeout: 20_000 });
  await expect(line).toHaveCount(0);
});

test("the app says it when the server is preparing", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "RUSTSRV-13" });
  await shellSays(page, "preparing");
  await goToApp(page);
  await expect(page.getByTestId("server-notice")).toContainText(/getting your data ready|preparando i dati/i, { timeout: 15_000 });
  await page.screenshot({ path: "test-results/visual-proof/server-preparing.png" });
});
