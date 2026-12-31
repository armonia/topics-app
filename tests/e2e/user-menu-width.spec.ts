/**
 * THE USER MENU IS AS WIDE AS THE COLUMN, AND SHORT.
 *
 * Measured, because only a browser knows: the menu starts and ends where the
 * user card does, at every width of the column, and never goes under the width
 * of a list. Then its rows, one fact each, and the road from every row that
 * left it to the place that took it in: two presses from the open menu, and by
 * name from the page's search and from ⌘K.
 *
 * @covers MENU-01, USERMENU-01, USERMENU-09, SETPAGE-08
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { member, setSidebarWidth, stubIdentity } from "./helpers/identity-stub";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { noticeBar, openNotices } from "./helpers/system-notice";
import { openProfileMenu } from "./helpers/open-perf-panel";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";
import { pressUserCard } from "./helpers/user-card";

hermetic(test);

const LIST = 320;
const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

async function edges(at: Locator): Promise<{ left: number; right: number; width: number }> {
  const b = await at.boundingBox();
  if (!b) throw new Error("not laid out");
  return { left: b.x, right: b.x + b.width, width: b.width };
}

async function openMenu(page: Page): Promise<{ card: Locator; menu: Locator }> {
  const card = page.getByTestId("identity-me-profile");
  await expect(card).toBeVisible({ timeout: 20_000 });
  await pressUserCard(card);
  const menu = page.getByTestId("profile-menu");
  await expect(menu).toBeVisible();
  return { card, menu };
}

/** The menu over the card: same left edge, and same right edge wherever the card is at least a list wide. */
async function expectAcross(card: Locator, menu: Locator): Promise<void> {
  await expect(async () => {
    const c = await edges(card);
    const m = await edges(menu);
    expect(Math.abs(m.left - c.left), `menu from ${m.left}, card from ${c.left}`).toBeLessThanOrEqual(1);
    expect(Math.abs(m.width - Math.max(LIST, c.width)), `menu ${m.width}, card ${c.width}`).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 5_000 });
}

/** The rows of the menu, by testid, in order: every button outside the account block. */
const rowsOf = (menu: Locator) => menu.evaluate((panel) => [...panel.querySelectorAll("button")]
  .filter((el) => el.getAttribute("data-testid") !== "account-identity" && !el.closest('[data-testid="account-signin"]'))
  .map((el) => el.getAttribute("data-testid")));

const ROWS = ["topics-menu-settings-row", "menu-system-status", "profile-menu-devices", "menu-version"];

for (const scheme of ["light", "dark"] as const) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 3440, height: 1440 }]) {
    test(`MENU-01i: ${viewport.width} px, ${scheme}: from the card's left edge to its right edge, whatever the column`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(viewport);
      // 400 is where the column stops: 420 is asked for, and clamped, as a drag past the end is.
      for (const [asked, drawn] of [[256, 256], [320, 320], [420, 400]] as const) {
        await goToApp(page);
        await setSidebarWidth(page, asked);
        const { card, menu } = await openMenu(page);
        await expect.poll(async () => Math.round((await edges(page.locator("[data-sidebar]").first())).width)).toBe(drawn);
        await expectAcross(card, menu);
        expect(await rowsOf(menu)).toEqual(ROWS);
        const inside = await menu.evaluate((el) => el.scrollWidth <= el.clientWidth);
        expect(inside, "a row runs out of the menu").toBe(true);
      }
    });
  }
}

test("MENU-01j: the open menu follows the column while it is dragged", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await setSidebarWidth(page, 256);
  const { card, menu } = await openMenu(page);
  // The drag's own handle would press outside and close the menu: the column alone is widened.
  await page.locator("[data-sidebar]").first().evaluate((el) => { (el as HTMLElement).style.width = "380px"; });
  await expect.poll(async () => (await edges(card)).width).toBeGreaterThan(LIST);
  await expectAcross(card, menu);
});

test("MENU-01k: the box of the system notices stands on its line the same way", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fakeTauriShell(page, () => async (cmd: string) => {
    if (cmd !== "server_notice") throw new Error(`unmocked command: ${cmd}`);
    return { state: "bun" };
  });
  await goToApp(page);
  for (const width of [256, 400]) {
    await setSidebarWidth(page, width);
    const panel = await openNotices(page);
    await expectAcross(noticeBar(page), panel);
  }
});

test("USERMENU-01b: at 834 px the same menu, inside the window", async ({ page }) => {
  await page.setViewportSize({ width: 834, height: 1112 });
  await goToApp(page);
  await setSidebarWidth(page, 256);
  await openProfileMenu(page);
  const menu = page.getByTestId("profile-menu");
  await expectAcross(page.getByTestId("identity-me-profile"), menu);
  expect(await rowsOf(menu)).toEqual(ROWS);
});

test("USERMENU-09c: on the phone the same rows, as wide as the sheet, each big enough for a finger", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await goToApp(page);
  await (await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu").click();
  const sheet = page.getByTestId("sidebar-topics-menu-panel");
  await expect(sheet.getByTestId("menu-version")).toBeVisible();
  const rows = (await rowsOf(sheet)).filter((id) => id !== null && ROWS.includes(id));
  expect(rows).toEqual(ROWS);
  for (const id of ROWS) {
    const b = await sheet.getByTestId(id).boundingBox();
    expect(b!.width, id).toBe(390);
    expect(b!.height, id).toBeGreaterThanOrEqual(44);
  }
  // The row leads to the index, a page to its section, and back to the index.
  await sheet.getByTestId("topics-menu-settings-row").click();
  await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "index");
  await page.getByTestId("settings-nav-agents").click();
  await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "agents");
  await page.getByTestId("settings-back").click();
  await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "index");
});

test("USERMENU-01c: a row says one fact at its end, or none", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({
    problems: [
      { id: "job:j1", type: "job-without-agent", severity: "error", sentence: "The scheduled job has no agent.", destination: { section: "jobs", ref: "j1" } },
      { id: "memory:m1", type: "memory-unreceived", severity: "warning", sentence: "Nobody receives it.", destination: { section: "memory" } },
    ], count: 2, types: [],
  })));
  await goToApp(page);
  const { menu } = await openMenu(page);
  await expect(menu.getByTestId("menu-system-problems")).toHaveText("2 da sistemare", { timeout: 10_000 });
  await expect(menu.getByTestId("menu-version-tail")).toHaveText(/^v\d+\.\d+\.\d+/);
  for (const id of ROWS) {
    const facts = await menu.getByTestId(id).evaluate((row) => {
      // Leaves that say something, less the row's own name: a chevron and an icon say nothing.
      const leaves = [...row.querySelectorAll("span, kbd")].filter((el) => el.children.length === 0 && (el.textContent ?? "").trim() !== "");
      return leaves.length - 1;
    });
    expect(facts, `facts at the end of ${id}`).toBeLessThanOrEqual(1);
  }
  const clipped = await menu.evaluate((el) => [...el.querySelectorAll("span")].filter((s) => s.scrollWidth > s.clientWidth + 1 && getComputedStyle(s).textOverflow === "ellipsis").map((s) => s.textContent));
  expect(clipped, "a name cut short by the fact beside it").toEqual([]);
});

/** Every row that left the menu: the two presses to its new place, its name for the search and for ⌘K, and what proves the arrival. */
const MOVED: ReadonlyArray<{ was: string; press: [string, string]; search: [string, string]; palette: [string, string]; there: string }> = [
  { was: "accounts and quotas", press: ["topics-menu-settings-row", "settings-nav-agents"], search: ["account", "providers"], palette: ["Provider", "providers"], there: "settings-section-agents" },
  { was: "usage", press: ["topics-menu-settings-row", "settings-nav-agents"], search: ["consumi", "consumption"], palette: ["Consumi", "usage"], there: "settings-open-dashboard" },
  { was: "friends", press: ["account-identity", "profile-friends-open"], search: ["amici", "friends"], palette: ["Amici", "friends"], there: "profile-friends-panel" },
  { was: "organizations", press: ["account-identity", "profile-organizations-open"], search: ["organizzazioni", "organizations"], palette: ["Organizzazioni", "organizations"], there: "settings-page-organization" },
  { was: "live terminals", press: ["menu-system-status", "live-terminals"], search: ["terminali", "liveTerminals"], palette: ["", ""], there: "live-terminals-list" },
];

for (const { was, press, search, palette, there } of MOVED) {
  test(`USERMENU-01d: «${was}» is two presses from the open menu, and found by name`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stubIdentity(page, {
      orgs: [{ id: "o1", name: "Gruppo 1" }],
      members: [member("io", "Utente Locale", Date.now()), member("p2", "Bruno Prova", Date.now())],
      people: [{ id: "io", displayName: "Utente Locale", isMe: true }, { id: "p2", displayName: "Bruno Prova", isMe: false }],
      friends: [{ id: "p2", displayName: "Bruno Prova", lastSeenAt: Date.now() }],
    });
    await goToApp(page);
    await openMenu(page);
    await page.getByTestId(press[0]).click();
    await page.getByTestId(press[1]).first().click();
    await expect(page.getByTestId(there).first()).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    // The shortcut opens the page the row names.
    await page.keyboard.press("ControlOrMeta+,");
    await expect(page.getByTestId("settings-pane")).toBeVisible();
    await page.getByTestId("settings-search").fill(search[0]);
    await expect(page.getByTestId(`settings-hit-${search[1]}`)).toBeVisible();

    if (palette[1]) {
      await page.keyboard.press("ControlOrMeta+k");
      const field = page.getByTestId("command-palette").getByTestId("browser-new-tab-input");
      await field.fill(palette[0]);
      await expect(page.locator(`[data-testid="new-tab-row"][data-value="${palette[1]}"]`)).toBeVisible();
    }
  });
}

test("USERMENU-09d: who asks to be your friend is said on your row, and the press opens the answer", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stubIdentity(page, { orgs: [], members: [], people: [{ id: "io", displayName: "Utente Locale", isMe: true }], friends: [] });
  await page.route("**/api/friendships", (r) => r.fulfill(json({
    friends: [], outgoing: [],
    incoming: [{ id: "p3", displayName: "Carla Prova", email: null, github: null, githubLogin: null, stats: null, isMe: false, counts: null, viewerFollows: false, followsViewer: false, since: 0, lastSeenAt: null }],
  })));
  await goToApp(page);
  const { menu } = await openMenu(page);
  await expect(menu.getByTestId("account-requests")).toHaveText("1 da accettare");
  await menu.getByTestId("account-identity").click();
  await expect(page.getByTestId("friend-accept-p3")).toBeVisible();
});
