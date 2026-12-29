/** The one door to Agents: its row in the column, then a place of the page. */
import { expect, type Locator, type Page } from "@playwright/test";

export async function openAgentsPlace(page: Page, place: "now" | "automations" | "channels"): Promise<Locator> {
  await page.getByTestId("sidebar-agents").click();
  const pane = page.getByTestId("agents-pane");
  await expect(pane).toBeVisible({ timeout: 20_000 });
  await pane.getByTestId(`agents-place-${place}`).click();
  await expect(pane).toHaveAttribute("data-place", place);
  return pane;
}

export async function openAutomations(page: Page): Promise<Locator> {
  return (await openAgentsPlace(page, "automations")).getByTestId("automations-pane");
}

export async function openAgentPage(page: Page, name: string): Promise<void> {
  await page.getByTestId("agents-place-agent").filter({ hasText: name }).click();
  await expect(page.getByTestId("agent-detail")).toContainText(name);
}

/** The head of an automation's row: what opens it, and what holds the focus. */
export const automationHead = (row: Locator): Locator => row.locator("[data-automation-head]");

/** The list opens by state (needs a look, coming up, off): picks another grouping, by its words on screen. */
export async function groupBy(page: Page, words: "Per progetto" | "Per motore"): Promise<void> {
  await page.getByTestId("automations-grouping").click();
  await page.getByRole("option", { name: words }).or(page.getByRole("menuitemradio", { name: words })).first().click();
}
