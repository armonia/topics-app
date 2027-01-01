import { expect, type Locator, type Page } from "@playwright/test";
import { LAYOUT_MOBILE_WIDTH } from "../../../client/src/hooks/useMobile";
import { openPhoneHomeTools } from "./phone-home-tools";
import { pressUserCard } from "./user-card";

export type SettingsSectionName = "appearance" | "sidebar" | "notifications" | "agents" | "connections" | "devices" | "people" | "system" | "help";

/**
 * THE ONE DOOR OF THE CHROME, opened through the gesture a person makes.
 *
 * On the desktop that door is the USER CARD at the foot of the column
 * (STATUSLINE-04, SIDEBAR-STATUS-01): the word «Topics» at the top stopped
 * being a menu when the five doors of the chrome (three chips at the foot, a
 * dropdown at the top) were folded into one. On the phone the column is a
 * drawer and the identity band does not exist, so the same rows still hang off
 * the title button there. Same rows, one component (`UserMenuBody`), reached
 * from two different triggers: this helper is
 * the only place that knows which trigger belongs to which screen, so a spec
 * asks for "the menu" and never for a testid that exists on one screen only.
 *
 * The split is decided on the VIEWPORT, which is the same signal the app
 * reads (`useMobile`, `LAYOUT_MOBILE_WIDTH`): a spec that runs under
 * `chromium-phone` or `chromium-touch` gets the phone door without naming it.
 *
 * Idempotent on purpose: a spec that already opened the menu must not toggle
 * it shut on the way in.
 */
export async function openProfileMenu(page: Page): Promise<void> {
  const rows = page.getByTestId("user-menu-rows");
  const width = page.viewportSize()?.width ?? Number.POSITIVE_INFINITY;
  const phone = width < LAYOUT_MOBILE_WIDTH;
  // On the phone the trigger left the column with its top row (MOBILE-CHROME-07):
  // it sits at the head of the Profile pane, which covers the drawer.
  if ((await rows.count()) > 0) return;
  const trigger = phone
    ? (await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu")
    : page.getByTestId("identity-me-profile");
  // Widened from a phone that opened a pane (the Profile one, for the menu),
  // the column comes back collapsed: open it the way a person does. Only after
  // the app had its time to mount: pressing on a column still loading closes it.
  if (!phone) {
    // ON SCREEN, not «visible»: a collapsed column is slid off with a
    // translateX and Playwright still calls its rows visible. Widened from a
    // phone that opened a pane, the column stays collapsed: reopen it from the
    // door on screen, the way a person does.
    const onScreen = async () => ((await trigger.boundingBox())?.x ?? -1) >= 0;
    await trigger.waitFor({ state: "attached", timeout: 20_000 });
    if (!(await onScreen())) {
      const reopen = page.locator('[data-testid="sidebar-reopen"], [title^="Apri la colonna"]').filter({ visible: true }).first();
      if (await reopen.count()) await reopen.click();
      else await page.keyboard.press("ControlOrMeta+b");
      await expect.poll(onScreen, { timeout: 10_000 }).toBe(true);
    }
  }
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  await pressUserCard(trigger);
  await expect(rows).toBeVisible({ timeout: 15_000 });
}

/** Opens the menu and presses «Sistema» (USERMENU-01): the menu closes on the System page. Hands back the page's section. */
export async function openSystemPage(page: Page): Promise<Locator> {
  await openProfileMenu(page);
  await page.getByTestId("menu-system-status").click();
  await expect(page.getByTestId("user-menu-rows")).toHaveCount(0, { timeout: 5_000 });
  const section = page.getByTestId("settings-section-system");
  await expect(section).toBeVisible({ timeout: 15_000 });
  return section;
}

/** One part of the System page (`health`, `agentsJobs`, `performance`, `terminals`, `processes`, `diskSpace`, `agentTools`), reached from the menu and its index on top. */
export async function openSystemPart(page: Page, part: string): Promise<Locator> {
  const section = await openSystemPage(page);
  await section.getByTestId(`settings-system-jump-${part}`).click();
  const spot = section.locator(`[data-setting="${part}"]`);
  await expect(spot).toBeInViewport({ timeout: 15_000 });
  return spot;
}

/**
 * Opens the performance figures, through the gesture a person actually makes:
 * the menu, «Sistema», «Prestazioni» in the index of the page. What this
 * installation holds (open tabs, archived, the bridge) is their last group.
 *
 * `connection-status` did NOT come along: that testid stayed OUTSIDE, on the
 * dot of the user card, because half the suite uses it to know the app is up
 * (layout.fixture, multi-client, tab-sync) and a handle behind a menu cannot
 * answer that question.
 */
export async function openPerfPanel(page: Page): Promise<Locator> {
  const part = await openSystemPart(page, "performance");
  // The figures are read only while they are in sight: wait for the first answer.
  await expect(part.getByTestId("settings-figure-memory")).toBeVisible({ timeout: 15_000 });
  // AND THE POINTER LEAVES: `TooltipDelegate` strips the `title` of whatever
  // sits under the pointer, so a spec reading those titles would find one of
  // them empty and blame the page.
  await page.mouse.move(0, 0);
  return part;
}

/** Shuts the menu, open or not. */
export async function closeProfileMenu(page: Page): Promise<void> {
  const rows = page.getByTestId("user-menu-rows");
  if ((await rows.count()) > 0) await page.keyboard.press("Escape");
  await expect(rows).toHaveCount(0, { timeout: 5_000 });
}

/**
 * Picks a section in the index of an open (or opening) Settings page; hands back
 * the section. The phone shows the index or one section, never both: a page left
 * on a section goes back to the index first.
 */
export async function pickSettingsSection(page: Page, section: SettingsSectionName): Promise<Locator> {
  const pane = page.getByTestId("settings-pane");
  await expect(pane).toBeVisible({ timeout: 15_000 });
  const back = page.getByTestId("settings-back");
  if (await back.isVisible()) await back.click();
  await pane.getByTestId(`settings-nav-${section}`).click();
  const panel = page.getByTestId(`settings-section-${section}`);
  await expect(panel).toBeVisible({ timeout: 15_000 });
  return panel;
}

/**
 * WHAT THE COLUMN SHOWS: archived and order.
 *
 * They are on the «Sidebar» page of the Settings: the menu's row, then the
 * index. The specs address them by testid: `settings-archived` and
 * `settings-order`.
 */
export async function openColumnViewMenu(page: Page): Promise<void> {
  await openProfileMenu(page);
  await page.getByTestId("topics-menu-settings-row").click();
  await pickSettingsSection(page, "sidebar");
  await page.mouse.move(0, 0);
}
