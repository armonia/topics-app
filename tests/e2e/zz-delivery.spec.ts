/** Pictures of the delivery, throwaway: the choice of a device with the column at 288, and on the phone at 375. */
import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { setSidebarWidth } from "./helpers/identity-stub";
import { openPlace } from "./helpers/settings-section";
import { E2E_BASE, E2E_TUNNEL_BASE } from "./helpers/test-server";

hermetic(test);
for (const scheme of ["light", "dark"] as const) for (const [width, height] of [[1440, 900], [375, 812]] as const) {
  test(`pictures ${scheme} ${width}`, async ({ page, request }, info) => {
    const dir = `test-results/visual-proof/delivery-${info.project.name}`; mkdirSync(dir, { recursive: true });
    const asked = await (await request.post(`${E2E_TUNNEL_BASE}/api/auth/pair/request`, { data: { name: "Phone" } })).json() as { requestId: string };
    const { deviceId } = await (await request.post(`${E2E_BASE}/api/auth/pair/approve`, { data: { requestId: asked.requestId } })).json() as { deviceId: string };
    for (const data of [{ name: "Telefono di prova" }, { access: "shared" }]) expect((await request.patch(`${E2E_BASE}/api/auth/devices/${deviceId}`, { data })).ok()).toBe(true);
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await setSidebarWidth(page, 288);
    await page.setViewportSize({ width, height });
    await openPlace(page, "devices/devices");
    const row = page.getByTestId("settings-pane").getByTestId("device-row").filter({ hasText: "Telefono di prova" }).first();
    await expect(row).toBeVisible();
    await page.waitForTimeout(3_500);
    await page.screenshot({ path: `${dir}/devices-${scheme}-${width}.png` });
    if (width === 375) await row.getByTestId("device-more").getByRole("button").click();
    else await row.getByTestId("device-access").click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${dir}/devices-open-${scheme}-${width}.png` });
    await request.delete(`${E2E_BASE}/api/auth/devices/${deviceId}`);
  });
}
