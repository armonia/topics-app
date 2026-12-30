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
