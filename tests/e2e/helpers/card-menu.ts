import { expect, type Locator } from "@playwright/test";

/** A card's own menu, from its «…»: under the pointer with a mouse, always there with a finger. The menu's locator. */
export async function openCardMenu(card: Locator): Promise<Locator> {
  await card.scrollIntoViewIfNeeded();
  await card.hover();
  await card.getByTestId("card-more").click();
  const menu = card.page().getByTestId("card-menu");
  await expect(menu).toBeVisible();
  return menu;
}
