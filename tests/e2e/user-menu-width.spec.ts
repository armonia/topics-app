/**
 * THE USER MENU IS AS WIDE AS THE COLUMN, AND SIX DOORS.
 *
 * Measured, because only a browser knows: the menu starts and ends where the
 * user card does, at every width of the column, and never goes under the width
 * of a list. Then its rows, exactly six, one fact each, and each one the door of
 * its page in one press, on the desktop and on the phone; and the road from every
 * row that left it to the place that took it in: two presses at most, and by name
 * from the page's search and from ⌘K.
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
import { openPlace } from "./helpers/settings-section";
import { SETTINGS_SECTIONS } from "../../client/src/components/SettingsPage/settingsIndex";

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

/** Everything a person can press or type into in the menu, by testid, in order. */
const rowsOf = (menu: Locator) => menu.evaluate((panel) => [...panel.querySelectorAll("button, a, input, select, textarea, [role=button], [role=menuitem]")]
  .map((el) => el.getAttribute("data-testid")));

const ROWS = ["account-identity", "menu-usage", "menu-people", "topics-menu-settings-row", "menu-system-status", "menu-version"];

/** The page each row opens in one press. «Settings» goes back to where it was left. */
const DOORS: ReadonlyArray<readonly [string, string]> = [["account-identity", "people"], ["menu-people", "people"], ["menu-system-status", "system"], ["menu-version", "help"]];

for (const scheme of ["light", "dark"] as const) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 3440, height: 1440 }]) {
    test(`MENU-01i: ${viewport.width} px, ${scheme}: from the card's left edge to its right edge, whatever the column`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(viewport);
      // 400 is where the column stops: 420 is asked for, and clamped, as a drag past the end is.
      for (const [asked, drawn] of [[256, 256], [288, 288], [320, 320], [420, 400]] as const) {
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
    return { state: "down", retry: true };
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
  // The grabber of the sheet is its frame, not a row.
  expect((await rowsOf(sheet)).filter((id) => id !== "sheet-grabber")).toEqual(ROWS);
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

test("USERMENU-01e: exactly six rows, and each opens its page in one press", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  const pane = page.getByTestId("settings-pane");
  for (const [row, section] of DOORS) {
    const { menu } = await openMenu(page);
    expect(await rowsOf(menu)).toEqual(ROWS);
    // Nothing points at a level: no arrow, no announcement of one.
    await expect(menu.locator("[aria-haspopup], [aria-expanded], .lucide-chevron-right")).toHaveCount(0);
    await menu.getByTestId(row).click();
    await expect(pane).toHaveAttribute("data-place", section);
    await expect(page.getByTestId(`settings-section-${section}`)).toBeVisible({ timeout: 15_000 });
    await expect(menu).toHaveCount(0);
  }
  const { menu } = await openMenu(page);
  await menu.getByTestId("topics-menu-settings-row").click();
  await expect(pane, "the page is where it was left").toHaveAttribute("data-place", "help");
  await expect(menu).toHaveCount(0);
});

test("USERMENU-01f: on the phone too, and a row pressed again after going back to the index", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await goToApp(page);
  const pane = page.getByTestId("settings-pane");
  const sheet = page.getByTestId("sidebar-topics-menu-panel");
  for (const [row, section] of [...DOORS, DOORS[3]!]) {
    await openProfileMenu(page);
    expect((await rowsOf(sheet)).filter((id) => id !== "sheet-grabber")).toEqual(ROWS);
    await expect(sheet.locator("[aria-haspopup], [aria-expanded], .lucide-chevron-right")).toHaveCount(0);
    await sheet.getByTestId(row).click();
    await expect(pane).toHaveAttribute("data-place", section);
    await expect(page.getByTestId(`settings-section-${section}`)).toBeVisible({ timeout: 15_000 });
    await expect(sheet).toHaveCount(0);
    await page.getByTestId("settings-back").click();
    await expect(pane).toHaveAttribute("data-place", "index");
  }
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

/** Every row that left the menu: the presses to its new place, its name for the search and for ⌘K, and what proves the arrival. */
const MOVED: ReadonlyArray<{ was: string; press: readonly string[]; search: [string, string]; palette: [string, string]; there: string }> = [
  { was: "accounts and quotas", press: ["topics-menu-settings-row", "settings-nav-agents"], search: ["account", "providers"], palette: ["Provider", "providers"], there: "settings-section-agents" },
  { was: "usage in the settings", press: ["topics-menu-settings-row", "settings-nav-agents"], search: ["consumi", "consumption"], palette: ["Consumi", "usage"], there: "settings-open-dashboard" },
  { was: "friends", press: ["menu-people"], search: ["amici", "friends"], palette: ["Amici", "friends"], there: "settings-friend-p2" },
  { was: "organizations", press: ["menu-people"], search: ["organizzazioni", "organizations"], palette: ["Organizzazioni", "organizations"], there: "settings-org-o1" },
  { was: "live terminals", press: ["menu-system-status", "settings-system-jump-terminals"], search: ["terminali", "terminals"], palette: ["", ""], there: "settings-terminals" },
  { was: "devices", press: ["topics-menu-settings-row", "settings-nav-devices"], search: ["dispositivi", "devices"], palette: ["Macchine", "machines"], there: "settings-this-device" },
  { was: "agents and jobs", press: ["menu-system-status", "settings-system-jump-agentsJobs"], search: ["lavori", "agentsJobs"], palette: ["", ""], there: "agents-jobs-filter" },
  { was: "signing in", press: ["account-identity"], search: ["accedi", "profileCard"], palette: ["", ""], there: "account-email" },
  { was: "restart and news", press: ["menu-version"], search: ["riavvia", "restart"], palette: ["", ""], there: "settings-changelog-all" },
];

for (const { was, press, search, palette, there } of MOVED) {
  test(`USERMENU-01d: «${was}» is two presses at most from the open menu, and found by name`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stubIdentity(page, {
      orgs: [{ id: "o1", name: "Gruppo 1" }],
      members: [member("io", "Utente Locale", Date.now()), member("p2", "Bruno Prova", Date.now())],
      people: [{ id: "io", displayName: "Utente Locale", isMe: true }, { id: "p2", displayName: "Bruno Prova", isMe: false }],
      friends: [{ id: "p2", displayName: "Bruno Prova", lastSeenAt: Date.now() }],
    });
    await page.route("**/api/auth/account", (r) => r.fulfill(json({ configured: true, linked: false })));
    await goToApp(page);
    await openMenu(page);
    for (const step of press) await page.getByTestId(step).first().click();
    await expect(page.getByTestId(there).first()).toBeVisible({ timeout: 15_000 });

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

test("USERMENU-09d: who asks to be your friend is said on the people's row, and the press opens the answer", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stubIdentity(page, { orgs: [], members: [], people: [{ id: "io", displayName: "Utente Locale", isMe: true }], friends: [] });
  await page.route("**/api/friendships", (r) => r.fulfill(json({
    friends: [], outgoing: [],
    incoming: [{ id: "p3", displayName: "Carla Prova", email: null, github: null, githubLogin: null, stats: null, isMe: false, counts: null, viewerFollows: false, followsViewer: false, since: 0, lastSeenAt: null }],
  })));
  await goToApp(page);
  const { menu } = await openMenu(page);
  await expect(menu.getByTestId("account-requests")).toHaveText("1 da accettare");
  await expect(menu.getByTestId("menu-people").getByTestId("account-requests")).toBeVisible();
  await menu.getByTestId("menu-people").click();
  await expect(page.getByTestId("settings-friend-accept-p3")).toBeInViewport({ timeout: 15_000 });
});

const HOUR = 3_600_000;
const person = (id: string, displayName: string, over: object = {}) => ({
  id, displayName, email: null, githubLogin: null, github: null, stats: null, counts: null, isMe: false,
  viewerFollows: false, followsViewer: false, sameOrg: false, lastSeenAt: Date.now(), ...over,
});

/** A hub with two accounts, `used` percent of their week gone, at `pointsPerHour`; and the people around. */
async function stageFigures(page: Page, { used, pointsPerHour }: { used: [number, number]; pointsPerHour: number }) {
  const asked: string[] = [];
  const note = (body: unknown) => (r: import("@playwright/test").Route) => { asked.push(new URL(r.request().url()).pathname); return r.fulfill(json(body)); };
  const reset = Math.round((Date.now() + 48 * HOUR) / 1000);
  const account = (name: string, pct: number, isActive: boolean) => ({ name, label: `${name}@example.com`, isActive, priority: 0, rateLimits: { sevenD: { utilization: pct / 100, reset } } });
  await stubIdentity(page, { orgs: [], members: [], people: [{ id: "io", displayName: "Utente Locale", isMe: true }], friends: [] });
  await page.route("**/api/hub-live", (r) => r.fulfill(json({ pace: { data: [], at: Date.now() } })));
  await page.route("**/api/switchboard/profiles", note({ profiles: [account("uno", used[0], true), account("due", used[1], false)] }));
  await page.route("**/api/quota-readings", note([]));
  await page.route("**/api/usage/quota**", note({
    read: true, total: 0, views: {}, week: [], pace: { reliable: true, pointsPerHour, hoursRead: 48, lastReadMs: Date.now() },
  }));
  // Bruno is a friend and a co-member: one person. Dario only follows: neither. Elena is away.
  await page.route(/\/api\/people(\?[^/]*)?$/, (r) => r.fulfill(json({ people: [
    person("io", "Utente Locale", { isMe: true, sameOrg: true }), person("b", "Bruno Prova", { sameOrg: true }), person("c", "Carla Prova", { sameOrg: true }),
    person("d", "Dario Prova", { followsViewer: true }), person("e", "Elena Prova", { sameOrg: true, lastSeenAt: Date.now() - HOUR }),
  ] })));
  await page.route("**/api/friendships", (r) => r.fulfill(json({ incoming: [], outgoing: [], friends: [{ ...person("b", "Bruno Prova"), since: 0 }] })));
  return asked;
}

test("USERMENU-01g: the week over every account, and who is here, each once; opening again asks for nothing", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const asked = await stageFigures(page, { used: [100, 62], pointsPerHour: 0.2 });
  await goToApp(page);
  await setSidebarWidth(page, 256);
  const { card, menu } = await openMenu(page);
  const week = menu.getByTestId("menu-usage-week");
  await expect(week).toHaveText("81% della settimana");
  await expect(week, "the other account still lasts").not.toHaveAttribute("data-short", "true");
  await expect(menu.getByTestId("menu-people-here")).toHaveText("2 qui adesso");
  await expectAcross(card, menu);
  const cut = await menu.evaluate((el) => [...el.querySelectorAll("span")].filter((s) => s.scrollWidth > s.clientWidth + 1 && getComputedStyle(s).textOverflow === "ellipsis").map((s) => s.textContent));
  expect(cut).toEqual([]);

  const before = asked.length;
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  const again = await openMenu(page);
  await expect(again.menu.getByTestId("menu-usage-week")).toHaveText("81% della settimana");
  expect(asked.length, asked.join(" ")).toBe(before);

  await again.menu.getByTestId("menu-usage").click();
  await expect(page.getByTestId("hub-usage-section")).toBeVisible({ timeout: 20_000 });
  await expect(again.menu).toHaveCount(0);
});

test("USERMENU-01h: amber when the week does not last, and nothing at all without a reading", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stageFigures(page, { used: [100, 90], pointsPerHour: 2 });
  await goToApp(page);
  const { menu } = await openMenu(page);
  await expect(menu.getByTestId("menu-usage-week")).toHaveAttribute("data-short", "true");
  await expect(menu.getByTestId("menu-usage")).toHaveAccessibleName(/non basta fino al rinnovo/);

  await page.route("**/api/switchboard/profiles", (r) => r.fulfill({ status: 502, body: "{}" }));
  await page.route(/\/api\/people(\?[^/]*)?$/, (r) => r.fulfill(json({ people: [person("io", "Utente Locale", { isMe: true })] })));
  await page.route("**/api/friendships", (r) => r.fulfill(json({ incoming: [], outgoing: [], friends: [] })));
  await goToApp(page);
  const { menu: bare } = await openMenu(page);
  await expect(bare.getByTestId("menu-version-tail")).toBeVisible();
  await expect(bare.getByTestId("menu-usage-week")).toHaveCount(0);
  await expect(bare.getByTestId("menu-people-here")).toHaveCount(0);
});

test("USERMENU-01i: the figures arrive without moving a row", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stageFigures(page, { used: [81, 81], pointsPerHour: 0.2 });
  let answer = () => {};
  const held = new Promise<void>((done) => { answer = done; });
  await page.route("**/api/switchboard/profiles", async (r) => { await held; await r.fallback(); });
  await goToApp(page);
  const { menu } = await openMenu(page);
  const tops = () => menu.evaluate((el) => [...el.querySelectorAll("button")].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; }));
  await expect(menu.getByTestId("menu-usage-week")).toHaveCount(0);
  const empty = await tops();
  answer();
  await expect(menu.getByTestId("menu-usage-week")).toHaveText("81% della settimana");
  expect(await tops()).toEqual(empty);
});

/** The pieces of the app the window has already downloaded, by name. */
const pieces = (page: Page) => page.evaluate(() => performance.getEntriesByType("resource").map((r) => r.name));

test("USERMENU-01j: warm while the app is idle, so a press nobody announced opens it in the same frame", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stubIdentity(page, { orgs: [], members: [], people: [{ id: "io", displayName: "Utente Locale", isMe: true }], friends: [] });
  await goToApp(page);
  await expect(page.getByTestId("identity-me-profile")).toBeVisible({ timeout: 20_000 });
  // No pointer near the card, as with a touch or a shortcut: the page asks for the piece by itself.
  await expect.poll(async () => (await pieces(page)).some((name) => /\/ProfileMenu-[^/]*\.js/.test(name)), { timeout: 15_000 }).toBe(true);
  const rows = await page.getByTestId("identity-me-profile").evaluate((card) => new Promise<number>((done) => {
    (card as HTMLButtonElement).click();
    requestAnimationFrame(() => done(document.querySelectorAll('[data-testid="user-menu-rows"] button').length));
  }));
  expect(rows, "the rows on the first frame after the press").toBe(ROWS.length - 1);
});

/** `surface.thing`: what `t()` prints for a word nobody brought. */
const BARE_KEY = /^(account|agentJobs|ai|appearance|auth|browser|calendar|devices|disk|home|liveTerminals|mcp|notif|perms|plan|quotaDefault|runtime|sdev|sessionDefaults|settings|settingsPage|statusBar|subagentCap|system|userBar|userMenu)\.[\w.-]+$/;

for (const language of ["it", "en"] as const) {
  test(`USERMENU-01k: the words travel with the menu and with each of the nine pages (${language})`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await stubIdentity(page, { orgs: [], members: [], people: [{ id: "io", displayName: "Utente Locale", isMe: true }], friends: [] });
    if (language === "en") await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), language: "en" })));
    await goToApp(page);
    const bare = () => page.evaluate(() => [...document.querySelectorAll("body *")].flatMap((el) => [
      ...[...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent?.trim() ?? ""),
      el.getAttribute("title") ?? "", el.getAttribute("aria-label") ?? "", el.getAttribute("placeholder") ?? "",
    ]).filter(Boolean));
    const { menu } = await openMenu(page);
    expect((await bare()).filter((text) => BARE_KEY.test(text)), "menu").toEqual([]);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    for (const section of SETTINGS_SECTIONS) {
      await openPlace(page, section);
      await expect(page.locator('[data-testid="settings-body"] [data-setting]').last()).toBeVisible({ timeout: 20_000 });
      expect((await bare()).filter((text) => BARE_KEY.test(text)), section).toEqual([]);
    }
  });
}
