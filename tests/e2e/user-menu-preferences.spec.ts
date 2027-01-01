/**
 * WHERE THE SETTINGS LIVE, seen from the user menu: the preferences are
 * sections of the Settings page one row away, and so are the devices, the account
 * and the machines; there is no Settings panel.
 *
 * Every assertion here is about a door that moved (change
 * `sidebar-menu-settings`): the control has to be where the person now looks,
 * apply on change without closing the menu, and write where the old page
 * wrote. The routes the app really reads are stubbed only where the server
 * cannot be put in the needed state (the device list and its gestures, the
 * account link, a refused revoke of the public page).
 *
 * @covers USERMENU-01
 * @covers USERMENU-02
 * @covers USERMENU-03
 * @covers USERMENU-04
 * @covers USERMENU-05
 * @covers USERMENU-06
 * @covers USERMENU-07
 * @covers USERMENU-09
 */
import { test, expect, type Page, type Route } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { openProfileMenu } from "./helpers/open-perf-panel";
import { openOrganizationPage, openOwnProfile, openSettingsFromMenu } from "./helpers/user-menu";
import { openDeviceMenu, pickInDeviceMenu } from "./helpers/device-menu";

hermetic(test);

const JSON_OK = { status: 200, contentType: "application/json" };

/** The app's root: the element that carries the font size (App.tsx). */
async function rootFontSize(page: Page): Promise<string> {
  return page.evaluate(() => {
    const root = Array.from(document.querySelectorAll<HTMLElement>("#root div")).find((el) => el.style.fontSize !== "");
    return root?.style.fontSize ?? "";
  });
}

interface FakeDevice {
  id: string;
  name: string;
  revokedAt: number | null;
  connected: boolean;
  current: boolean;
  role: "owner" | "guest";
  person: { id: string; name: string } | null;
}

/**
 * `/api/auth/devices` and its three gestures, with state: a rename renames, a
 * revoke revokes, a move moves. Returns the calls, so a test can assert what
 * the level sent and not only what it shows.
 */
async function fakeDevices(page: Page, people: Array<{ id: string; name: string; owner: boolean }>) {
  const devices: FakeDevice[] = [{
    id: "dev-phone", name: "Telefono di prova", revokedAt: null, connected: true, current: false,
    role: "owner", person: people[0] ? { id: people[0].id, name: people[0].name } : null,
  }];
  const calls: Array<{ method: string; body: unknown }> = [];
  await page.route("**/api/auth/devices", (route) => route.fulfill({
    ...JSON_OK,
    body: JSON.stringify({ thisComputer: { name: "Questo computer", current: true }, devices, people }),
  }));
  await page.route("**/api/auth/devices/*", async (route: Route) => {
    const method = route.request().method();
    const body = route.request().postDataJSON() as { name?: string; personId?: string } | null;
    calls.push({ method, body });
    const device = devices[0];
    if (method === "DELETE") device.revokedAt = Date.now();
    if (method === "PATCH" && body?.name) device.name = body.name;
    if (method === "PATCH" && body?.personId) {
      const p = people.find((x) => x.id === body.personId);
      device.person = p ? { id: p.id, name: p.name } : null;
    }
    await route.fulfill({ ...JSON_OK, body: JSON.stringify({ ok: true }) });
  });
  return calls;
}

test.describe("il menu utente: le preferenze sono le pagine delle Impostazioni", () => {
  test("USERMENU-01: tema e testo si cambiano dalla pagina Aspetto, a due clic dal menu", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-01" });
    await request.put("/api/ui-state/theme", { data: JSON.stringify("system"), headers: { "Content-Type": "application/json" } });
    try {
      await goToApp(page);
      const level = await openSettingsFromMenu(page, "appearance");
      const dark = level.getByTestId("settings-theme-dark");
      await expect(level.getByTestId("settings-theme-system")).toHaveAttribute("aria-checked", "true");
      await dark.click();

      await expect(page.locator("html")).toHaveClass(/(^|\s)dark(\s|$)/);
      await expect(dark).toHaveAttribute("aria-checked", "true");
      await expect.poll(async () => JSON.stringify(await (await request.get("/api/ui-state/theme")).json()), { timeout: 10_000 })
        .toContain("dark");
      // The text size from the keyboard: two steps up, then back.
      const size = level.locator('[data-setting="fontSize"] [role="slider"]');
      const start = Number(await size.getAttribute("aria-valuenow"));
      expect(start).toBe(13);
      await size.focus();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      await expect(size).toHaveAttribute("aria-valuenow", "15");
      await expect.poll(() => rootFontSize(page)).toBe("15px");
      // Back where it was: the settings outlive this test on the shared server.
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await expect(size).toHaveAttribute("aria-valuenow", "13");
      await expect.poll(() => rootFontSize(page)).toBe("13px");
    } finally {
      await request.put("/api/ui-state/theme", { data: JSON.stringify("system"), headers: { "Content-Type": "application/json" } });
    }
  });

  test("USERMENU-02: la pagina Colonna dice l'ordine attivo, e la riga della board sta qui", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-02" });
    // One chat with a tab, so the state view has a row to draw: since
    // notifications-redesign a chat with unread and no tab is not in the
    // sidebar unless it is lit (ATTN-14), and the baseline topics are not.
    const chat = await createTopic(page.request, `View Mode Chat ${Date.now()}`);
    await resetPaneStore(page.request, [chat.id]);
    await goToApp(page);
    const level = await openSettingsFromMenu(page, "view");
    const timeline = level.getByTestId("settings-order-timeline");
    const byState = level.getByTestId("settings-order-state");
    await expect(timeline).toHaveAttribute("aria-checked", "true");
    await byState.click();
    await expect(byState).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("sidebar-state-section-rest")).toBeVisible({ timeout: 10_000 });
    await timeline.click();
    await expect(timeline).toHaveAttribute("aria-checked", "true");

    const boardRow = level.getByTestId("settings-boardRow");
    await expect(boardRow).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("sidebar-board-generale")).toBeVisible();
    await boardRow.click();
    await expect(boardRow).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("sidebar-board-generale")).toHaveCount(0);
    await boardRow.click();
    await expect(page.getByTestId("sidebar-board-generale")).toBeVisible();

    await deleteTopic(page.request, chat.id);
  });

  test("USERMENU-03: l'ingranaggio del campanello apre la pagina Notifiche, e un progetto silenziato si riattiva da lì", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-03" });
    await goToApp(page);
    await page.getByTestId("inbox-button").click();
    await expect(page.getByTestId("inbox-panel")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("notification-settings-button").click();

    const level = page.getByTestId("settings-section-notifications");
    await expect(level).toBeVisible({ timeout: 10_000 });
    await expect(level.getByTestId("notif-enabled")).toHaveAttribute("role", "switch");
    // This device always has its row, the others when there are some.
    await expect(level.getByTestId("push-status")).toBeVisible({ timeout: 10_000 });

    // A muted project is listed there and comes back with one gesture.
    const before = await (await request.get("/api/ui-state/settings")).json() as unknown;
    const current = (before && typeof before === "object" && "value" in (before as Record<string, unknown>)
      ? (before as { value: unknown }).value
      : before) as Record<string, unknown> | null;
    const muted = "/tmp/e2e-muted/progetto-silenziato";
    await request.put("/api/ui-state/settings", {
      data: { ...(current ?? {}), mutedProjects: [muted] },
      headers: { "Content-Type": "application/json" },
    });
    try {
      await goToApp(page);
      const again = await openSettingsFromMenu(page, "notifications");
      const row = again.getByTestId(`muted-project-${muted}`);
      await expect(row).toBeVisible({ timeout: 10_000 });
      await expect(row).toContainText("progetto-silenziato");
      await row.getByTestId("muted-project-unmute").click();
      await expect(row).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => {
        const raw = localStorage.getItem("app-settings");
        return raw ? (JSON.parse(raw) as { mutedProjects?: string[] }).mutedProjects ?? [] : [];
      })).toEqual([]);
    } finally {
      await request.put("/api/ui-state/settings", {
        data: { ...(current ?? {}), mutedProjects: [] },
        headers: { "Content-Type": "application/json" },
      });
    }
  });
});

test.describe("i dispositivi si gestiscono dove si vedono", () => {
  test("USERMENU-04: rinomina, Di chi è con due persone, revoca con conferma in linea, i revocati sotto il loro titolo", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-04" });
    const people = [{ id: "p-1", name: "Proprietario", owner: true }];
    const calls = await fakeDevices(page, people);
    await goToApp(page);
    let level = await openSettingsFromMenu(page, "devices");
    const rows = level.getByTestId("device-row");
    await expect(rows).toHaveCount(2, { timeout: 10_000 });

    // The computer has neither menu nor bin.
    await expect(rows.first().getByTestId("device-more")).toHaveCount(0);
    await expect(rows.first().getByTestId("device-revoke")).toHaveCount(0);
    // One person: no «whose is it».
    const phone = rows.nth(1);
    const menu = await openDeviceMenu(phone);
    await expect(menu.getByRole("menuitem", { name: "Rinomina" })).toBeVisible();
    await expect(menu.getByRole("menuitemradio")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // Escape cancels the rename and leaves the page there.
    await pickInDeviceMenu(phone, "Rinomina");
    const field = level.getByTestId("device-rename-field");
    await expect(field).toBeFocused();
    await field.fill("Nome che non resta");
    await page.keyboard.press("Escape");
    await expect(field).toHaveCount(0);
    await expect(level).toBeVisible();
    await expect(phone.getByTestId("device-name")).toHaveText("Telefono di prova");

    // Enter saves.
    await pickInDeviceMenu(phone, "Rinomina");
    await level.getByTestId("device-rename-field").fill("Telefono di Anna");
    await page.keyboard.press("Enter");
    await expect(phone.getByTestId("device-name")).toHaveText("Telefono di Anna", { timeout: 10_000 });
    expect(calls).toContainEqual({ method: "PATCH", body: { name: "Telefono di Anna" } });

    // A second person: the row gains «whose is it», which moves the device.
    people.push({ id: "p-2", name: "Collega", owner: false });
    await openSettingsFromMenu(page, "appearance");
    level = await openSettingsFromMenu(page, "devices");
    await expect(level.getByTestId("device-owner")).toContainText("Proprietario", { timeout: 10_000 });
    await pickInDeviceMenu(level.getByTestId("device-row").nth(1), "Collega");
    await expect(level.getByTestId("device-owner")).toContainText("Collega", { timeout: 10_000 });
    expect(calls).toContainEqual({ method: "PATCH", body: { personId: "p-2" } });

    // Revoke asks in line, with the focus on the safe answer.
    await level.getByTestId("device-revoke").click();
    await expect(level.getByTestId("device-revoke-cancel")).toBeFocused();
    await expect(level.getByRole("dialog")).toHaveCount(0);
    await level.getByTestId("device-revoke-confirm").click();
    await expect(level.getByTestId("device-row")).toHaveCount(1, { timeout: 10_000 });
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    await level.getByTestId("devices-revoked-level").click();
    await expect(level.getByTestId("devices-revoked").getByTestId("device-revoked-row")).toContainText("Telefono di Anna");
  });

  test("USERMENU-04b: ogni riga dice quando è stata vista e da dove, un revocato quando, e una lettura fallita lo dice con Riprova", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-04" });
    const minute = 60_000;
    const now = Date.now();
    const devices = [
      { id: "dev-away", name: "Telefono lontano", revokedAt: null, connected: false, current: false, role: "owner",
        person: null, lastSeenAt: now - (3 * 60 + 5) * minute, firstIp: "::ffff:192.168.1.4" },
      { id: "dev-gone", name: "Tablet perso", revokedAt: now - (2 * 24 * 60 + 60) * minute, connected: false, current: false,
        role: "owner", person: null, lastSeenAt: null, firstIp: null },
    ];
    // The route fails until the test lets it answer: the level has to say so.
    let answers = false;
    await page.route("**/api/auth/devices", (route) => answers
      ? route.fulfill({
        ...JSON_OK,
        body: JSON.stringify({ thisComputer: { name: "Questo computer", current: true }, devices, people: [{ id: "p-1", name: "Proprietario", owner: true }] }),
      })
      : route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "down" }) }));
    await goToApp(page);
    const level = await openSettingsFromMenu(page, "devices");
    const failed = level.getByText("Non riesco a leggere l’elenco dei dispositivi.");
    await expect(failed).toBeVisible({ timeout: 10_000 });

    answers = true;
    await level.getByTestId("devices-retry").click();
    await expect(failed).toHaveCount(0, { timeout: 10_000 });
    const away = level.getByTestId("device-row").nth(1);
    await expect(away.getByTestId("device-name")).toHaveText("Telefono lontano");
    // Paired before Topics kept what a device is: the line waits for its next use.
    await expect(away.getByTestId("device-kind")).toHaveCount(0);
    await expect((await openDeviceMenu(away)).getByRole("menuitem", { name: "Primo accesso da 192.168.1.4" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(away.getByTestId("device-when")).toHaveText("3 h fa");

    await level.getByTestId("devices-revoked-level").click();
    const revoked = level.getByTestId("devices-revoked").getByTestId("device-revoked-row");
    await expect(revoked).toContainText("Tablet perso");
    await expect(revoked.getByTestId("device-revoked-when")).toHaveText("revocato 2 g fa");
  });

  test("USERMENU-06: ⌘, apre la pagina Impostazioni, il menu non ha righe per Piano e form, e Macchine ha l'aggiunta di un nodo ma non l'elenco dei dispositivi", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-06" });
    await goToApp(page);
    const menu = page.getByTestId("profile-menu");
    await expect(async () => {
      await page.keyboard.press("Meta+Comma");
      await expect(page.getByTestId("settings-pane")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await expect(menu).toHaveCount(0);
    // No Settings window and no row that opens one: one home per setting.
    await expect(page.getByTestId("settings-panel")).toHaveCount(0);
    await openProfileMenu(page);
    await expect(menu.getByTestId("topics-menu-settings")).toHaveCount(0);
    // The plan and the machines on their Settings page; the forms live where
    // they are used (SETHOME-01).
    for (const row of ["plan", "nodes", "providers", "tools", "calendar"]) {
      await expect(menu.getByTestId(`topics-menu-${row}`)).toHaveCount(0);
    }
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    const machines = (await openSettingsFromMenu(page, "devices")).locator('[data-setting="machines"]');
    await machines.getByTestId("settings-machine-add").click();
    const nodes = machines.getByTestId("settings-page-nodes");
    await expect(nodes.getByTestId("settings-node-pair")).toBeVisible({ timeout: 15_000 });
    await expect(nodes.getByTestId("device-row")).toHaveCount(0);
    await expect(nodes.getByTestId("devices-active")).toHaveCount(0);
  });
});

test.describe("chi sei sta nella tab Profilo", () => {
  test("USERMENU-05: un vecchio collegamento apre la tab Profilo, dove Persone e Fuori da Topics hanno una casa", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-05" });
    await page.route("**/api/app-settings/profile-token", async (route) => {
      if (route.request().method() !== "DELETE") { await route.fallback(); return; }
      await route.fulfill({ ...JSON_OK, status: 500, body: JSON.stringify({ error: "profile token store unavailable" }) });
    });
    await goToApp(page);
    // An old link to the organisation lands on the Profile tab's page.
    await openOrganizationPage(page);
    await expect(page.getByTestId("profile-pane").getByTestId("settings-page-organization")).toBeVisible();
    await expect(page.getByTestId("settings-panel")).toHaveCount(0);

    await openOwnProfile(page, "people");
    await expect(page.getByTestId("list-people").or(page.getByTestId("list-people-empty")).first()).toBeVisible();

    await page.getByTestId("profile-outside-open").click();
    const outside = page.getByTestId("profile-outside-panel");
    await expect(outside).toBeVisible();
    await expect(outside.getByTestId("discord-card")).toBeVisible({ timeout: 15_000 });
    const publish = outside.getByTestId("profile-public-publish");
    await expect(publish).toBeVisible({ timeout: 15_000 });
    await publish.click();
    const revoke = outside.getByTestId("profile-public-revoke");
    await expect(revoke).toBeVisible({ timeout: 10_000 });
    await revoke.click();
    await expect(outside.getByTestId("profile-public-error")).toBeVisible({ timeout: 10_000 });
    await expect(revoke).toBeVisible();
    // The profile tab has no field to sign in: that is on «Profile and plan».
    await expect(page.getByTestId("profile-pane").getByTestId("account-email")).toHaveCount(0);
  });
});

test.describe("il menu da tastiera", () => {
  test("USERMENU-07: dalla card, con le frecce, fino alle Impostazioni (Aspetto) e al tema", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-07" });
    await request.put("/api/ui-state/theme", { data: JSON.stringify("system"), headers: { "Content-Type": "application/json" } });
    try {
      await goToApp(page);
      await openProfileMenu(page);
      const row = page.getByTestId("topics-menu-settings-row");
      // Down the first level until the Settings row holds the focus; the page
      // opens on Appearance.
      for (let i = 0; i < 40; i += 1) {
        if (await row.evaluate((el) => el === document.activeElement)) break;
        await page.keyboard.press("ArrowDown");
      }
      await expect(row).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("settings-section-appearance")).toBeVisible();
      const system = page.getByTestId("settings-theme-system");
      await system.focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByTestId("settings-theme-light")).toHaveAttribute("aria-checked", "true");
    } finally {
      await request.put("/api/ui-state/theme", { data: JSON.stringify("system"), headers: { "Content-Type": "application/json" } });
    }
  });
});

test.describe("sul telefono il menu del titolo è il menu utente", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("USERMENU-09: dalla mia riga si accede e si esce, dalla pagina si rinomina e si revoca, con bersagli da 44 px", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-09" });
    let linked = false;
    await page.route("**/api/auth/account", async (route) => {
      if (route.request().method() === "DELETE") {
        linked = false;
        await route.fulfill({ ...JSON_OK, body: JSON.stringify({ ok: true }) });
        return;
      }
      await route.fulfill({
        ...JSON_OK,
        body: JSON.stringify(linked
          ? { configured: true, linked: true, accountId: "acc-e2e", email: "someone@example.invalid", personId: "p-e2e", personName: "Chi usa l'app", linkedAt: Date.now() }
          : { configured: true, linked: false }),
      });
    });
    await page.route("**/api/auth/account/code", (route) => route.fulfill({ ...JSON_OK, body: JSON.stringify({ ok: true }) }));
    await page.route("**/api/auth/account/verify", async (route) => {
      linked = true;
      await route.fulfill({ ...JSON_OK, body: JSON.stringify({ ok: true }) });
    });
    const calls = await fakeDevices(page, [{ id: "p-1", name: "Proprietario", owner: true }]);

    await goToApp(page);
    // Your row is the way in: one tap from the sheet, and the field is in sight.
    await openProfileMenu(page);
    await expect(page.getByTestId("account-line")).toHaveText("Non collegato", { timeout: 15_000 });
    await page.getByTestId("account-identity").click();
    await expect(page.getByTestId("sidebar-topics-menu-panel")).toHaveCount(0);
    const people = page.getByTestId("settings-section-people");
    const addressField = people.getByTestId("account-email");
    await expect(addressField).toBeInViewport({ timeout: 15_000 });
    await addressField.fill("someone@example.invalid");
    await people.getByTestId("account-send-code").click();
    await people.getByTestId("account-code").fill("123456");
    await people.getByTestId("account-verify").click();
    const signOut = people.getByTestId("account-signout");
    await expect(signOut).toBeVisible({ timeout: 10_000 });
    await expect(people.getByTestId("settings-profile-line")).toContainText("someone@example.invalid");

    // Rename and revoke from the Devices page, with no target under 44px (USERMENU-07).
    const level = await openSettingsFromMenu(page, "devices");
    const mine = level.getByTestId("device-row").nth(1);
    await expect(mine.getByTestId("device-more")).toBeVisible({ timeout: 10_000 });
    const small = await level.evaluate((el) => Array.from(
      el.querySelectorAll<HTMLElement>('button, input, [role="spinbutton"], [role="radio"], [role="combobox"]'),
    ).filter((b) => b.getBoundingClientRect().height > 0 && b.getBoundingClientRect().height < 44)
      .map((b) => `${b.getAttribute("data-testid") ?? b.getAttribute("aria-label") ?? b.textContent}: ${Math.round(b.getBoundingClientRect().height)}`));
    expect(small).toEqual([]);
    await pickInDeviceMenu(mine, "Rinomina");
    await level.getByTestId("device-rename-field").fill("Telefono rinominato");
    await page.keyboard.press("Enter");
    await expect(level.getByTestId("device-row").getByText("Telefono rinominato")).toBeVisible({ timeout: 10_000 });
    await pickInDeviceMenu(mine, "Revoca");
    await level.getByTestId("device-revoke-confirm").click();
    await expect(level.getByTestId("device-row")).toHaveCount(1, { timeout: 10_000 });
    expect(calls.map((c) => c.method)).toEqual(["PATCH", "DELETE"]);

    // Sign out: asked first, and the way in is back in its place.
    await openSettingsFromMenu(page, "people");
    await signOut.click();
    const dialog = page.getByRole("dialog", { name: "Scollega" });
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    await dialog.getByRole("button", { name: "Conferma" }).click();
    await expect(people.getByTestId("account-email")).toBeVisible({ timeout: 10_000 });
  });
});
