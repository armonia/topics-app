/**
 * ACCESS section (card 3f468723, CONN-03): Settings lists the registered
 * connections with their state and the time of the last check. The rows are
 * created through the API with commands that always pass or always fail.
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { openHomePanel } from "./helpers/user-menu";

test("the Access section lists each connection with state and last check", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CONN-03" });
  const add = (name: string, check: string) =>
    request.post(`${E2E_BASE}/api/connections`, {
      data: { name, kind: "cli-token", checkCommand: [check], renewCommand: ["true"], usedBy: "e2e" },
      ignoreHTTPSErrors: true,
    });
  for (const [name, check] of [["E2E token ok", "true"], ["E2E token broken", "false"]]) {
    const res = await add(name, check);
    expect(res.ok()).toBeTruthy();
    const { connection } = (await res.json()) as { connection: { id: string } };
    // The Renew button's route also runs the check, which stamps the last check time.
    await request.post(`${E2E_BASE}/api/connections/${connection.id}/renew`, { ignoreHTTPSErrors: true });
  }

  await goToApp(page);
  const panel = await openHomePanel(page, "connections");
  const rows = panel.getByTestId("connection-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "E2E token ok" }).getByTestId("connection-status")).toHaveText("Valid");
  await expect(rows.filter({ hasText: "E2E token broken" }).getByTestId("connection-status")).toHaveText("Expired, renewing");
  await expect(rows.filter({ hasText: "E2E token ok" }).getByTestId("connection-last-check")).toContainText("Last check");
  await expect(rows.first().getByTestId("connection-renew")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("connections-section.png") });
});
