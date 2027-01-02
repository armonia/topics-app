import type { Page } from "@playwright/test";

/**
 * Opens the profile sections (effort, Fast, delegate, Run in Topics) of the
 * composer's panel. With little room beside the pill they start folded under
 * one row, so the models keep the height; with enough room there is no row and
 * nothing to do. The panel must already be open.
 */
export async function unfoldProfile(page: Page): Promise<void> {
  const panel = page.getByTestId("session-profile-panel");
  // The row is drawn in the same render as the list: once the list is there,
  // its absence means the sections are already spread out.
  await panel.getByTestId("model-selector-panel").waitFor({ state: "visible", timeout: 10_000 });
  const more = panel.getByTestId("session-profile-more");
  if ((await more.count()) > 0 && (await more.getAttribute("aria-expanded")) !== "true") await more.click();
}
