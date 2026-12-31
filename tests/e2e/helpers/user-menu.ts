import { expect, type Locator, type Page } from "@playwright/test";
import { openProfileMenu, pickSettingsSection } from "./open-perf-panel";

/**
 * EVERY SETTING HAS ONE HOME, and these are its doors.
 *
 * The user menu is four rows, each the door of a page of the Settings: you
 * (profile, account, plan), Settings where it was left, System, help with the
 * version (`openProfileMenu` picks the trigger of the screen). Everything else is a
 * section of that page, picked in its index. The other forms live where they are
 * used and one host draws them (`openHomePanel`): AI providers beside the model
 * selector, MCP tools beside the composer's «+», the calendar beside its tile
 * (SETHOME-01). The profile and the organisation are the Profile tab. A spec asks
 * for the page or the panel, never for the row that opens it on one screen only.
 */
const SETTINGS_PAGE = {
  appearance: "appearance", notifications: "notifications", view: "sidebar", agents: "agents", connections: "connections",
  devices: "devices", people: "people", system: "system", help: "help",
} as const;

export type SettingsPageName = keyof typeof SETTINGS_PAGE;

/**
 * Opens a page of the Settings through the user menu (SETPAGE-08): the row, then
 * the section in the index; hands back the page's section.
 */
export async function openSettingsFromMenu(page: Page, name: SettingsPageName): Promise<Locator> {
  const section = SETTINGS_PAGE[name];
  await openProfileMenu(page);
  await page.getByTestId("topics-menu-settings-row").click();
  return pickSettingsSection(page, section);
}

/**
 * Asks the app for a page of the Settings the way a door inside it does
 * (`openSettingsPlace`), with no menu: the section, or one setting of it
 * (`devices`, `devices/machines`). Retried for the same reason as below.
 */
export async function requestSettings(page: Page, place: string): Promise<Locator> {
  const section = page.getByTestId(`settings-section-${place.split("/")[0]}`);
  await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible, [data-testid="sidebar-reopen"]:visible').first()).toBeVisible({ timeout: 20_000 });
  await expect(async () => {
    await page.evaluate((hash) => {
      window.location.hash = hash;
      window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
    }, `#impostazioni/${place}`);
    await expect(section).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  return section;
}

/**
 * Asks for a page of your own profile on the two events `apriProfilo` sends
 * (open the Profile utility, then land on the page). Retried, because the
 * listeners exist only once the app has mounted, and the page event is heard
 * by the pane only once the pane is there.
 */
async function requestProfilePage(page: Page, pagina: string, landed: Locator): Promise<void> {
  await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible, [data-testid="sidebar-reopen"]:visible').first()).toBeVisible({ timeout: 20_000 });
  await expect(async () => {
    await page.evaluate((p) => {
      window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "profile" } }));
      window.dispatchEvent(new CustomEvent("topics:profile-page", { detail: { pagina: p, personId: null } }));
    }, pagina);
    await expect(landed).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
}

/**
 * Asks for the user menu without a level, the way `/comandi` and the first-run
 * setup do: the focus lands on its first row. Once, not retried: wrap it where
 * the app may not be listening yet.
 */
export async function requestUserMenu(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-user-menu"));
  });
}

/** Your own profile in the Profile tab, optionally with one of its panels open. */
export async function openOwnProfile(page: Page, panel?: "people" | "outside" | "privacy"): Promise<Locator> {
  const profile = page.getByTestId("self-profile");
  await requestProfilePage(page, "profile", profile);
  if (panel) {
    await page.getByTestId(`profile-${panel}-open`).click();
    await expect(page.getByTestId(`profile-${panel}-panel`)).toBeVisible({ timeout: 15_000 });
  }
  return profile;
}

/** The organisation page, which the Profile tab hosts. */
export async function openOrganizationPage(page: Page): Promise<Locator> {
  const org = page.getByTestId("settings-page-organization");
  await requestProfilePage(page, "organization", org);
  return org;
}

/** The forms that live where they are used, drawn by `HomePanelHost`. */
export type HomePanelName = "providers" | "tools" | "calendar" | "worktrees" | "connections" | "disk";

/**
 * Opens one of those forms the way a door with no anchor of its own does (the
 * palette's command, `topics:open-home`): beside its home when the home is on
 * screen, a centred sheet when it is not, a bottom sheet on the phone. Retried,
 * because the host listens only once the app has mounted. Hands back the panel.
 * The real doors (the selector's footer, the «+», the tile's menu) have specs
 * of their own (`settings-homes.spec.ts`).
 *
 * Providers and keys is a level of the model selector (model selector
 * revision 2026-10-04, §5.1): with a model chip on screen it opens inside that
 * chip's selector, with none as a centred sheet. Either way the levels are
 * `ai-providers-settings`, and that is what comes back.
 */
export async function openHomePanel(page: Page, home: HomePanelName): Promise<Locator> {
  const panel = home === "providers" ? page.getByTestId("ai-providers-settings") : page.getByTestId(`home-panel-${home}`);
  // The column, or on a phone the bottom row: the Profile pane covers the drawer.
  await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible, [data-testid="sidebar-reopen"]:visible').first()).toBeVisible({ timeout: 20_000 });
  await expect(async () => {
    if (await panel.isVisible()) return;
    await page.evaluate((h) => {
      window.dispatchEvent(new CustomEvent("topics:open-home", { detail: { home: h } }));
    }, home);
    await expect(panel).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  return panel;
}
