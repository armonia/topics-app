/**
 * LAYOUT-FOCUS-01: no container cuts the halo of a field and no control beside it
 * is touched by it, on the surfaces that hold most of the app's fields. When this
 * fails, the container gets room: the halo is not taken off.
 */
import { expect, test, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { haloFaults } from "./helpers/halo-room";
import { openHomePanel, openOrganizationPage, requestUserMenuLevel } from "./helpers/user-menu";

hermetic(test);

let chat: string;
test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "LAYOUT-FOCUS-01" });
  chat = (await createTopic(request, "E2E-HaloRoom")).id;
  await resetPaneStore(request, [chat]);
});
test.afterEach(async ({ request }) => { await deleteTopic(request, chat); });

async function board(page: Page) {
  await page.getByTestId("new-tab-button").first().click();
  await page.getByTestId("new-tab-create-board").click();
  await expect(page.getByTestId("kanban-board")).toBeVisible();
}

const SURFACES: Record<string, (page: Page) => Promise<unknown>> = {
  "the filter of the board": board,
  "the settings of the board": async (page) => { await board(page); await page.getByTestId("kanban-board").getByTitle("Impostazioni auto-dispatch").click(); await expect(page.getByTestId("board-settings-panel")).toBeVisible(); },
  "the settings of a chat": async (page) => {
    await page.getByTestId(`pane-tab-${chat}`).click({ button: "right" });
    await page.getByTestId("tab-sheet").getByRole("menuitem", { name: "Impostazioni della chat" }).click();
  },
  plan: (page) => requestUserMenuLevel(page, "plan"),
  appearance: (page) => requestUserMenuLevel(page, "appearance"),
  notifications: (page) => requestUserMenuLevel(page, "notifications"),
  devices: (page) => requestUserMenuLevel(page, "devices"),
  machines: (page) => requestUserMenuLevel(page, "nodes"),
  providers: (page) => openHomePanel(page, "providers"),
  tools: (page) => openHomePanel(page, "tools"),
  calendar: (page) => openHomePanel(page, "calendar"),
  worktrees: (page) => openHomePanel(page, "worktrees"),
  connections: (page) => openHomePanel(page, "connections"),
  organisation: (page) => openOrganizationPage(page),
  "find in the page": (page) => page.keyboard.press("ControlOrMeta+f"),
  "a new project": (page) => page.keyboard.press("ControlOrMeta+Shift+n"),
};

/** The same doors under a finger, where a sheet as wide as the screen leaves the least room. */
const ON_THE_PHONE = ["plan", "appearance", "notifications", "devices", "machines", "providers", "tools", "calendar", "worktrees", "connections"];

async function roomOn(page: Page, name: string) {
  await goToApp(page);
  await SURFACES[name](page);
  await page.waitForTimeout(700); // the panel's own entrance, which moves it
  const { read, faults } = await haloFaults(page);
  test.info().annotations.push({ type: "fields read", description: String(read) });
  expect(faults).toEqual([]);
}

for (const name of Object.keys(SURFACES)) test(`every halo has its room: ${name}`, ({ page }) => roomOn(page, name));

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  for (const name of ON_THE_PHONE) test(`every halo has its room, on a phone: ${name}`, ({ page }) => roomOn(page, name));
});
