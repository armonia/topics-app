/**
 * ACCESS section (card 3f468723, CONN-03): Settings lists the registered
 * connections with their state and the time of the last check. The rows are
 * created through the API with commands that always pass or always fail.
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { openHomePanel } from "./helpers/user-menu";

hermetic(test);

for (const width of [375, 768, 1440, 3440]) {
// A unique tag per attempt: a retry must not meet the rows of the first one.
const tag = `${width}-${Math.random().toString(36).slice(2, 7)}`;
test(`the Access section lists each connection with state and last check at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  test.info().annotations.push({ type: "spec", description: "CONN-03" });
  const add = (name: string, check: string) =>
    request.post(`${E2E_BASE}/api/connections`, {
      data: { name, kind: "cli-token", checkCommand: [check], renewCommand: ["true"], usedBy: "e2e" },
      ignoreHTTPSErrors: true,
    });
  for (const [name, check] of [[`E2E ok ${tag}`, "true"], [`E2E broken ${tag}`, "false"]]) {
    const res = await add(name, check);
    expect(res.ok()).toBeTruthy();
    const { connection } = (await res.json()) as { connection: { id: string } };
    // The Renew button's route also runs the check, which stamps the last check time.
    await request.post(`${E2E_BASE}/api/connections/${connection.id}/renew`, { ignoreHTTPSErrors: true });
  }

  await goToApp(page);
  const panel = await openHomePanel(page, "connections");
  const rows = panel.getByTestId("connection-row");
  await expect(rows.filter({ hasText: `E2E ok ${tag}` }).getByTestId("connection-status")).toHaveText("Valida");
  await expect(rows.filter({ hasText: `E2E broken ${tag}` }).getByTestId("connection-status")).toHaveText("Scaduta, rinnovo in corso");
  await expect(rows.filter({ hasText: `E2E ok ${tag}` }).getByTestId("connection-last-check")).toContainText("Ultimo controllo");
  await expect(rows.first().getByTestId("connection-renew")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `test-results/visual-proof/connections-section-${width}.png` });
});
}
