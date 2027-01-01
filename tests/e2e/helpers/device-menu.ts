/** The «⋯» at the end of a device's row on the Settings page. */
import type { Locator } from "@playwright/test";

/** Opens the row's menu and gives it back. */
export async function openDeviceMenu(row: Locator): Promise<Locator> {
  await row.getByTestId("device-more").getByRole("button").click();
  return row.getByTestId("device-more").getByRole("menu");
}

/** One press in the row's menu: rename, a person's name, on a phone revoke. */
export async function pickInDeviceMenu(row: Locator, name: string | RegExp): Promise<void> {
  const menu = await openDeviceMenu(row);
  await menu.locator('[role="menuitem"], [role="menuitemradio"]').filter({ hasText: name }).click();
}
