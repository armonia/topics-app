import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";

hermetic(test);

/**
 * The desktop shell says it went back to the previous server (RUSTSRV-13). The
 * shell's side is in `desktop-tauri/src-tauri/src/server_fallback/tests.rs`;
 * here it is faked at `__TAURI_INTERNALS__`, the one thing a browser lacks.
 */
test("the way back to the previous server is said in the app", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "RUSTSRV-13" });
  await fakeTauriShell(page, () => async (cmd: string) => {
    if (cmd !== "server_notice") throw new Error(`unmocked command: ${cmd}`);
    return { state: "bun" };
  });
  await goToApp(page);

  const line = page.getByTestId("server-fallback-notice");
  await expect(line).toBeVisible({ timeout: 15_000 });
  // The four widths the design-system gate asks for.
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    const detail = page.locator('[data-notice-detail="server"]');
    await expect(async () => {
      if (!(await detail.isVisible())) await page.getByTestId("system-notice").click({ timeout: 2_000 });
      await expect(detail).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await page.screenshot({ path: `test-results/visual-proof/server-fallback-${width}.png` });
  }
});

/** Fakes the shell with one thing to say about its server; the page counts how often it was asked. */
const shellSays = (page: Parameters<typeof fakeTauriShell>[0], state: string) =>
  fakeTauriShell(page, (said: string) => async (cmd: string) => {
    if (cmd !== "server_notice") throw new Error(`unmocked command: ${cmd}`);
    const seen = window as unknown as { noticeAsked?: number };
    seen.noticeAsked = (seen.noticeAsked ?? 0) + 1;
    return { state: said };
  }, state);

test("a closed notice stays closed when the window reloads", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "RUSTSRV-13" });
  await shellSays(page, "bun");
  await goToApp(page);

  const line = page.getByTestId("server-fallback-notice");
  await expect(line).toBeVisible({ timeout: 15_000 });
  const detail = page.locator('[data-notice-detail="server"]');
  await expect(async () => {
    if (!(await detail.isVisible())) await page.getByTestId("system-notice").click({ timeout: 2_000 });
    await expect(detail).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await detail.getByRole("button", { name: /close|chiudi/i }).click();
  await expect(line).toHaveCount(0);

  await page.reload();
  // The reloaded page has asked twice: the first answer has been drawn.
  await page.waitForFunction(() => ((window as unknown as { noticeAsked?: number }).noticeAsked ?? 0) >= 2, undefined, { timeout: 20_000 });
  await expect(line).toHaveCount(0);
});

for (const [state, title] of [["preparing", /getting your data ready|preparando i dati/i], ["down", /cannot start its server|non riesce ad avviare/i]] as const) {
  test(`the app says it when the server is ${state}`, async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "RUSTSRV-13" });
    await shellSays(page, state);
    await goToApp(page);
    await expect(page.getByTestId("server-fallback-notice")).toContainText(title, { timeout: 15_000 });
    await page.screenshot({ path: `test-results/visual-proof/server-${state}.png` });
  });
}
