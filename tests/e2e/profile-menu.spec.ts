/**
 * THE USER MENU IS FOUR DOORS, AND THE NAME CARRIES NO NUMBER.
 *
 * 1. NO LEVELS. Every row opens its page of the Settings and closes the menu: a
 *    pointer resting on a row, or the arrow keys, open nothing beside or inside it.
 * 2. WHAT THE LEVELS SAID IS ON THE PAGES, and it is read the same way: the
 *    devices from the route each time, the agents counted where they are listed.
 * 3. NO NUMBER ON YOUR NAME: the test counts the rows and compares them with the
 *    figure of the list.
 *
 * The agents are seeded through the route the app really reads
 * (`/api/topics/streaming`, the authoritative snapshot of the chats mid-reply),
 * not by poking a store: what is being tested is the whole path from the server
 * fact to the digit on the page.
 *
 * @covers STATUSLINE-05
 *
 * @covers USERMENU-01
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { presenceSummary, type PresenceCounts } from "../../shared/presence-phrase";
import { attentionUpdated } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { openSystemPart } from "./helpers/open-perf-panel";
import { pressUserCard } from "./helpers/user-card";
import { openSettingsFromMenu } from "./helpers/user-menu";

hermetic(test);

const ROWS = ["account-identity", "menu-usage", "menu-people", "topics-menu-settings-row", "menu-system-status", "menu-version"];

/** Opens the one door of the chrome and hands back its panel. */
async function openProfileMenu(page: Page): Promise<Locator> {
  const card = page.getByTestId("identity-me-profile");
  await expect(card).toBeVisible({ timeout: 20_000 });
  await pressUserCard(card);
  const menu = page.getByTestId("profile-menu");
  await expect(menu).toBeVisible({ timeout: 10_000 });
  // The account block used to be a lazy chunk that landed after the panel
  // was visible, growing it by its own height (313 -> 369, measured). It now
  // ships with the menu (the test below pins that); the wait stays as the
  // check that the header is there before any height is read.
  await expect(menu.getByTestId("account-identity")).toBeVisible({ timeout: 10_000 });
  return menu;
}

/** The viewport box of a locator, rounded: the assertions are about which side
 *  of the panel the level is on, not about sub-pixels. */
async function box(locator: Locator): Promise<{ left: number; right: number; top: number; height: number }> {
  const b = await locator.boundingBox();
  if (!b) throw new Error("the element has no box: it is not laid out");
  return { left: Math.round(b.x), right: Math.round(b.x + b.width), top: Math.round(b.y), height: Math.round(b.height) };
}

/** `/api/auth/devices` in the route's own shape: the computer apart in
 *  `thisComputer` (the loopback caller IS it, so it is `current`), the paired
 *  devices in `devices` with `current: false`, since a loopback request carries
 *  no session cookie to match. `fromIpad` is the same answer to a request from
 *  the iPad: the computer is no longer `current`, the iPad is. */
function devicesRoute(phone: string, ipadConnected: boolean, fromIpad = false) {
  const paired = (id: string, name: string, connected: boolean, current: boolean) => ({
    id, name, role: "owner", createdAt: 1, person: null,
    lastSeenAt: 2, firstIp: null, revokedAt: null, connected, current,
  });
  return JSON.stringify({
    thisComputer: { name: "Questo computer", current: !fromIpad },
    people: [],
    devices: [paired("dev-1", phone, true, false), paired("dev-2", "iPad", ipadConnected, fromIpad)],
  });
}

test.describe("il menu utente si apre intero", () => {
  test("nessun istante del menu senza chi sei in cima: le righe non scivolano sotto il puntatore", async ({ page }) => {
    await goToApp(page);
    const card = page.getByTestId("identity-me-profile");
    await expect(card).toBeVisible({ timeout: 20_000 });
    // EVERY BATCH OF DOM CHANGES, NOT A LATE LOOK. A header that lands a
    // frame after the panel is already there when any locator reads the page,
    // so the watch goes in before the click and counts each batch in which the
    // panel stands without the account row. That gap is what made the rows
    // slide down one under the pointer: in CI on 20/11 the pointer that had
    // just opened System found the row above it there and opened that instead.
    await page.evaluate(() => {
      const w = window as unknown as { __menuWithoutHeader: number };
      w.__menuWithoutHeader = 0;
      new MutationObserver(() => {
        const menu = document.querySelector('[data-testid="profile-menu"]');
        if (menu && !menu.querySelector('[data-testid="account-identity"]')) w.__menuWithoutHeader += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
    await pressUserCard(card);
    await expect(page.getByTestId("profile-menu").getByTestId("account-identity")).toBeVisible({ timeout: 10_000 });
    const without = await page.evaluate(() => (window as unknown as { __menuWithoutHeader: number }).__menuWithoutHeader);
    expect(without, "batches of DOM changes in which the menu stood without its header").toBe(0);
  });
});

test.describe("il menu utente sono porte, non livelli", () => {
  test("nessuna riga apre un pannello, nemmeno col puntatore fermo sopra, e il menu non cambia altezza", async ({ page }) => {
    await goToApp(page);
    const menu = await openProfileMenu(page);
    const before = await box(menu);
    await expect(menu.locator("[aria-haspopup], [aria-expanded]")).toHaveCount(0);
    for (const id of ROWS) {
      await menu.getByTestId(id).hover();
      // Longer than the 150 ms a level waited before it opened on a resting pointer: two animation frames past the row's own hover.
      await page.evaluate(() => new Promise<void>((done) => { const from = performance.now(); const tick = () => { if (performance.now() - from > 400) done(); else requestAnimationFrame(tick); }; tick(); }));
      await expect(page.locator('[role="menu"], [role="dialog"]:not([data-testid="profile-menu"])')).toHaveCount(0);
      expect((await box(menu)).height, `${id}: the menu changed height`).toBe(before.height);
    }
  });

  test("da tastiera: le frecce scendono fra le righe, Invio apre la pagina, Escape torna alla card", async ({ page }) => {
    await goToApp(page);
    const menu = await openProfileMenu(page);
    await menu.getByTestId("account-identity").focus();
    await page.keyboard.press("ArrowDown");
    for (const id of ["menu-usage", "menu-people"]) {
      await expect(menu.getByTestId(id)).toBeFocused();
      await page.keyboard.press("ArrowDown");
    }
    await expect(menu.getByTestId("topics-menu-settings-row")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByTestId("menu-system-status")).toBeFocused();
    await page.keyboard.press("End");
    await expect(menu.getByTestId("menu-version")).toBeFocused();
    await page.keyboard.press("Home");
    await expect(menu.getByTestId("account-identity")).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId("identity-me-profile")).toBeFocused();

    const again = await openProfileMenu(page);
    await again.getByTestId("menu-system-status").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("settings-section-system")).toBeVisible({ timeout: 15_000 });
    await expect(again).toHaveCount(0);
  });

  test("i dispositivi partono dal computer che usi, e senza telefoni la pagina dice cosa fare", async ({ page }) => {
    // The real test server, no stub: a fresh install on a Mac with no phone,
    // which is the state most people meet this list in.
    await goToApp(page);
    const section = await openSettingsFromMenu(page, "devices");
    // THE DEVICE YOU ARE LOOKING FROM IS THERE. The route sends it apart
    // (`thisComputer`), and a list that read only `devices` dropped it.
    const mine = section.getByTestId("settings-this-device");
    await expect(mine.getByTestId("device-row")).toHaveCount(1, { timeout: 10_000 });
    await expect(mine.getByTestId("device-name")).not.toBeEmpty();
    await expect(mine).toContainText("Lo stai usando adesso");
    await expect(section.getByTestId("device-row")).toHaveCount(1);
    await expect(section.getByTestId("devices-none")).toBeVisible();
  });

  test("la pagina elenca computer e telefoni, e si rilegge ogni volta che ci torni", async ({ page }) => {
    let phone = "iPhone";
    let ipadConnected = false;
    await page.route("**/api/auth/devices", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: devicesRoute(phone, ipadConnected) }));
    await goToApp(page);
    let section = await openSettingsFromMenu(page, "devices");
    const rows = section.getByTestId("device-row");
    // The computer first, and the only one «in use»: a loopback request matches no paired device.
    await expect(rows).toHaveCount(3, { timeout: 10_000 });
    await expect(rows.nth(1)).toContainText("iPhone");
    await expect(rows.nth(2)).toContainText("iPad");
    await expect(section.getByText("Lo stai usando adesso")).toHaveCount(1);
    expect(await section.locator('[data-testid="device-row"][data-connected="true"]').count(), "the computer and the iPhone are live").toBe(2);

    // A RENAME ELSEWHERE AND A PHONE CONNECTING SEND NO EVENT: the page reads the
    // route again when you come back to it, from another section or another tab.
    phone = "iPhone di Anna";
    ipadConnected = true;
    await openSettingsFromMenu(page, "appearance");
    section = await openSettingsFromMenu(page, "devices");
    await expect(rows.nth(1)).toContainText("iPhone di Anna", { timeout: 10_000 });
    await expect(section.locator('[data-testid="device-row"][data-connected="true"]')).toHaveCount(3);

    phone = "iPhone di Bruno";
    await page.evaluate(() => { window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "profile" } })); });
    await expect(page.getByTestId("profile-pane")).toBeVisible({ timeout: 15_000 });
    await expect(section).toBeHidden();
    await page.evaluate(() => { window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } })); });
    await expect(rows.nth(1)).toContainText("iPhone di Bruno", { timeout: 10_000 });
  });

  test("dall'iPad il computer non si chiama «Questo computer», e quello in uso è l'iPad", async ({ page }) => {
    // The same route answering a request from the iPad: the computer is the
    // one the server runs on, not the one in your hand.
    await page.route("**/api/auth/devices", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: devicesRoute("iPhone", true, true) }));
    await goToApp(page);
    const section = await openSettingsFromMenu(page, "devices");
    const mine = section.getByTestId("settings-this-device");
    await expect(mine).toContainText("iPad", { timeout: 10_000 });
    await expect(mine).toContainText("Lo stai usando adesso");
    await expect(section.getByText("Lo stai usando adesso")).toHaveCount(1);
    await expect(section).not.toContainText("Questo computer");
    await expect(section.getByTestId("device-row").filter({ hasText: "Il computer dei dati" })).toHaveCount(1);
    await expect(section.getByTestId("device-row").filter({ hasText: "iPhone" })).toHaveCount(1);
  });

  test("il menu è largo come la card, e il numero della versione non ha un tooltip né un secondo evidenziato", async ({ page }) => {
    // The column at its widest drag: the menu spans the card it stands on (MENU-01).
    await page.addInitScript(() => {
      const raw = localStorage.getItem("app-settings");
      const settings: Record<string, unknown> = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      settings.sidebarWidth = 400;
      settings.sidebarCollapsed = false;
      localStorage.setItem("app-settings", JSON.stringify(settings));
    });
    await goToApp(page);
    const menu = await openProfileMenu(page);
    const host = await box(menu);
    const card = await box(page.getByTestId("identity-me-profile"));
    expect(card.right - card.left, "the column did not widen, so this proves nothing").toBeGreaterThan(340);
    expect(host.right - host.left, "the menu is not as wide as the card").toBe(card.right - card.left);
    expect(host.left, "the menu does not start where the card starts").toBe(card.left);

    const tail = menu.getByTestId("menu-version-tail");
    await expect(tail).toBeVisible({ timeout: 10_000 });
    await menu.getByTestId("menu-version").hover();
    // Soft, so a regression of both halves reports both: one row, one highlight.
    await expect.soft(tail).not.toHaveAttribute("title", /./);
    await expect.soft(tail).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  });

  test("il menu è corto: sei righe e nessun'altra, una sola porta alle Impostazioni", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "SETHOME-01" }, { type: "spec", description: "USERMENU-01" });
    await goToApp(page);
    const menu = await openProfileMenu(page);
    // THE EXACT LIST, written out: a row added to the menu has to be added here by hand.
    const found = await menu.evaluate((panel) => Array.from(panel.querySelectorAll("button, a, input, [role]")).map((el) => el.getAttribute("data-testid")));
    expect(found).toEqual(ROWS);
    await expect(menu.getByRole("button", { name: "Impostazioni", exact: true })).toHaveCount(1);
  });

  test("la scheda col nome non porta numeri, e «Agenti e lavori» conta le righe che elenca", async ({ page, request }) => {
    // Two chats mid-reply, said by the route the app polls for exactly this.
    const first = await createTopic(request, "E2E Agent One");
    const second = await createTopic(request, "E2E Agent Two");
    await page.route("**/api/topics/streaming", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sessions: [
            { topicId: first.id, sessionKey: `k-${first.id}`, state: "streaming" },
            { topicId: second.id, sessionKey: `k-${second.id}`, state: "streaming" },
          ],
        }),
      }));

    await goToApp(page);

    // The card knows (its tooltip says so in words) and carries no number.
    const card = page.getByTestId("identity-me-profile");
    await expect.poll(() => card.getAttribute("title"), { timeout: 20_000 }).toMatch(/\b2 al lavoro/);
    await expect(card.locator("[data-notification-count]")).toHaveCount(0);

    // The names and the number live on the same page as what the work costs
    // (STATUSLINE-05): the filter counts the rows it lists.
    const level = await openSystemPart(page, "agentsJobs");
    await expect(level.getByTestId("agents-jobs-filter-running-count")).toHaveText("2", { timeout: 10_000 });
    const rows = level.getByTestId("active-agent-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("E2E Agent");
    expect(await rows.count()).toBe(2);

    await page.screenshot({ path: "test-results/profile-menu/agents.png" });
  });

  test("una chat in attesa del suo lavoro in background è un agente al lavoro, fra gli altri", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BGVIS-03" });
    // No turn open, but the last one left an agent running: the route says
    // `background`, and that work holds a CLI in RAM right now.
    const chat = await createTopic(request, "E2E Background Agent");
    // The installation as the presence route counts it at that instant: open
    // chats, and NONE at work, because by the route's own rule a session with
    // background work only is no open stream.
    const presence: PresenceCounts = { openSessions: 12, workingSessions: 0, activeTasks: 0, focusProject: null };
    try {
      await page.route("**/api/system/presence", (r) =>
        r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(presence) }));
      await page.route("**/api/topics/streaming", (r) =>
        r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            sessions: [{
              topicId: chat.id, sessionKey: `k-${chat.id}`, state: "background",
              tasks: [{ type: "local_agent", description: "Verifica build" }], lastSignalAt: Date.now(),
            }],
          }),
        }));

      // The state `working` with its task comes from the attention state
      // (notifications-redesign, one state since 2026-10-04): staged as the
      // server writes it, after the snapshot of the socket, which replaces
      // whatever came before.
      const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
      await goToApp(page);
      await expect.poll(() => ws.getByType("attention:init").length, { timeout: 15_000 }).toBeGreaterThan(0);
      ws.send(attentionUpdated(`topic:${chat.id}`, {
        state: "working",
        background: [{ id: "agent-1", kind: "agent", label: "Verifica build", startedAt: new Date().toISOString() }],
      }));
      // THE CARD'S TOOLTIP counts the rows of the level, not the route's
      // working count, which would read "no agent at work" here.
      // Built with the phrase's own function, so no wording is frozen here.
      const card = page.getByTestId("identity-me-profile");
      await expect.poll(() => card.getAttribute("title"), { timeout: 20_000 })
        .toContain(presenceSummary({ ...presence, workingSessions: 1 }, "it"));
      expect(await card.getAttribute("title")).not.toContain(presenceSummary(presence, "it"));

      const level = await openSystemPart(page, "agentsJobs");
      // One row per chat, among the ones at work: a job it waits for is work,
      // and the row says it is pending (BGVIS-03).
      const rows = level.getByTestId("active-agent-row");
      await expect(rows).toHaveCount(1, { timeout: 10_000 });
      await expect(rows.first()).toContainText("E2E Background Agent");
      await expect(rows.first().getByTestId("agents-jobs-pending")).toBeVisible();
      await expect(level.getByTestId("agents-jobs-filter-running-count")).toHaveText("1");
    } finally {
      await deleteTopic(request, chat.id).catch(() => {});
    }
  });
});
