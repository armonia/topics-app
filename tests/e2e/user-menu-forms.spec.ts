/**
 * A FORM STAYS A FORM, ON THE PAGE AND IN ITS OWN PANEL.
 *
 * On 02/10 the Settings window went and its forms became levels of the user
 * menu; on 03/10 AI providers, tools and calendar moved where they are used,
 * drawn by one host (SETHOME-01); the plan and the machines are sections of the
 * Settings page. What a regression would break first:
 *
 *  · the plan, on «Profile and plan», answers without opening anything: it names
 *    the plan, its seats and an expiry that is close, whole;
 *  · a form in its panel behaves like a form: every key typed into a field lands
 *    there (letters, space, Home, End, arrows, Enter), Escape in the field closes
 *    only the panel, a selector's list does not take the panel down with it;
 *  · a half-typed licence survives the user menu opening and closing over it, and
 *    a refused confirmation moves nothing;
 *  · the menu asked for by a command opens with its first row focused, open or
 *    not, and no element of the old panel exists; the bell's gear still lands on
 *    Notifications.
 *
 * The Claude plan is a fact of the machine's credentials, which the isolated
 * server does not have: the providers snapshot is passed through with the two
 * labels the server would add (`server/providers/claude/subscription.ts`), on
 * HTTP and on the socket. Every other read is the real server's.
 *
 * Video on: this is behaviour, and the recording is the proof.
 *
 * @covers USERMENU-06, USERMENU-10, SETHOME-01
 */
import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openProfileMenu } from "./helpers/open-perf-panel";
import { openHomePanel, openSettingsFromMenu, requestUserMenu } from "./helpers/user-menu";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

type Snapshot = { providers: Array<Record<string, unknown> & { name: string }>; defaultProvider: string | null };

/**
 * The snapshot as the server would send it on a machine signed in to Claude
 * Max 20x, with the default runtime: `topics` (`DEFAULT_AGENT_RUNTIME`), which
 * signs in with the same credentials as the claude CLI, so both rows carry the
 * plan. The default stays `topics` on purpose: a fixture that made Claude Code
 * the default hid a tail that never named the plan for most people.
 */
function withClaudePlan(snapshot: Snapshot): Snapshot {
  const subscription = { type: "max", tier: "default_claude_max_20x" };
  const claudeRow = (name: string, label: string, isDefault: boolean) => ({
    status: "ready", models: [], requirements: [], fetchedAt: new Date().toISOString(),
    ...snapshot.providers.find((p) => p.name === name),
    name, label, isDefault, subscription,
  });
  const others = snapshot.providers
    .filter((p) => p.name !== "claude-code" && p.name !== "topics")
    .map((p) => ({ ...p, isDefault: false }));
  return {
    ...snapshot,
    defaultProvider: "topics",
    providers: [claudeRow("topics", "Topics", true), claudeRow("claude-code", "Claude Code", false), ...others],
  };
}

async function claudeMaxMachine(page: Page) {
  await page.route("**/api/providers/snapshot", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: withClaudePlan(await response.json() as Snapshot) });
  });
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket: WebSocketRoute) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string" && message.includes('"providers:snapshot"')) {
        const frame = JSON.parse(message) as { snapshot?: Snapshot };
        if (frame.snapshot) frame.snapshot = withClaudePlan(frame.snapshot);
        socket.send(JSON.stringify(frame));
      } else socket.send(message);
    });
    socket.onMessage((message) => server.send(message));
  });
}

test.describe("il menu utente è la casa di ogni impostazione", () => {
  test.afterEach(async ({ request }) => {
    await request.post("/api/test/plan-usage", { data: { clear: true } });
  });

  test("USERMENU-10: la pagina dice il piano gratuito senza aprire niente, e del pannello e dei moduli usciti non resta niente", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-10" });
    await claudeMaxMachine(page);
    await goToApp(page);
    await openProfileMenu(page);
    const menu = page.getByTestId("profile-menu");

    // The forms that left for where they are used have no row, and no tail.
    for (const gone of ["providers", "tools", "calendar", "nodes"]) {
      await expect(menu.getByTestId(`topics-menu-${gone}`)).toHaveCount(0);
    }
    await expect(menu).not.toContainText("Piano");
    // The old door and the old window: gone.
    await expect(page.getByTestId("topics-menu-settings")).toHaveCount(0);
    await expect(page.getByTestId("settings-panel")).toHaveCount(0);
    // A free plan has no expiry to say.
    await page.keyboard.press("Escape");
    const section = await openSettingsFromMenu(page, "people");
    await expect(section.getByTestId("settings-plan-current")).toContainText("Piano gratuito", { timeout: 15_000 });
    await expect(section.getByTestId("settings-plan-expiry")).toHaveCount(0);
  });

  test("USERMENU-06a: il modulo dei provider nel suo pannello si comporta da modulo", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "SETHOME-01" });
    await claudeMaxMachine(page);
    // A five-hour window at 42%, as the CLI would report it: the level puts it
    // next to the plan it belongs to.
    await request.post("/api/test/plan-usage", { data: { fiveHour: { utilization: 42, resetsAtMs: Date.now() + 2 * 3_600_000 } } });
    // A key is never sent anywhere real: the server answers as a provider
    // refusing it would, which also proves Enter reached the form.
    const sent: string[] = [];
    await page.route("**/api/providers/*/configure", async (route) => {
      sent.push((route.request().postDataJSON() as { apiKey: string }).apiKey);
      await route.fulfill({ status: 400, json: { error: "Connection rejected. Check the API key.", code: "api_key_rejected" } });
    });
    await goToApp(page);
    // No chat open, so no model selector on screen: the panel is a sheet of
    // its own in the middle of the window.
    const level = await openHomePanel(page, "providers");

    // The plan and how much of it is spent, read together in Claude Code's
    // detail (model selector revision 2026-10-04, §5.5).
    await level.getByTestId("provider-card-claude-code").getByTestId("provider-card-open").click();
    const plan = level.getByTestId("providers-claude-plan");
    await expect(plan).toContainText("Abbonamento Claude Max 20x", { timeout: 15_000 });
    await expect(level.getByTestId("providers-claude-usage")).toContainText("42%");
    await page.keyboard.press("Escape");

    // A field: every key lands in it, none moves the menu.
    await level.getByTestId("providers-add-key").click();
    const field = level.getByTestId("api-key-form-openai").locator("input");
    await field.click();
    await page.keyboard.type("sk-proj AbC");
    // The keys a menu owns (its arrows, Home and End, the level's ArrowLeft)
    // stay with the field: the focus does not leave it, the level stays, and
    // nothing typed is lost. Where the caret goes is the engine's business
    // (Home on a Mac WebKit field is not Home on Windows), so the caret is put
    // at the end explicitly before typing on.
    for (const key of ["Home", "End", "ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp"]) {
      await page.keyboard.press(key);
      await expect(field, `after ${key}`).toBeFocused();
    }
    await expect(level).toBeVisible();
    await expect(field).toHaveValue("sk-proj AbC");
    await field.evaluate((el) => { const input = el as HTMLInputElement; input.setSelectionRange(input.value.length, input.value.length); });
    await page.keyboard.type("-9 Z");
    await expect(field).toHaveValue("sk-proj AbC-9 Z");
    await page.keyboard.press("Enter");
    await expect(level.getByTestId("api-key-form-openai").getByRole("alert")).toContainText("Chiave API rifiutata", { timeout: 10_000 });
    expect(sent).toEqual(["sk-proj AbC-9 Z"]);
    await expect(level).toBeVisible();
    await page.keyboard.press("Escape");

    // A selector's list lives in a portal outside the panel: choosing in it
    // is not a press outside.
    await level.getByTestId("provider-card-topics").getByTestId("provider-card-open").click();
    const runtime = level.getByRole("combobox", { name: "Motore degli agenti", exact: true });
    await runtime.click();
    const listbox = page.getByRole("listbox").last();
    await expect(listbox).toBeVisible();
    await listbox.locator('[role="option"][aria-selected="true"]').first().click();
    await expect(listbox).toHaveCount(0);
    await expect(level).toBeVisible();

    // Escape with the list closed goes back to the list, the next closes the
    // sheet, and only the sheet.
    await page.keyboard.press("Escape");
    await expect(level.getByTestId("providers-level")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(level).toHaveCount(0);
    await expect(page.getByTestId("profile-menu")).toHaveCount(0);
  });

  test("USERMENU-06b: la riga del piano avvisa la scadenza, intera anche con molti posti, e una conferma annullata non muove niente", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-06" });
    // A team licence twelve days from its end: the only plan with «remove»,
    // and inside the thirty days in which the row names the expiry.
    const expiresAt = Date.now() + 12 * 86_400_000 + 3_600_000;
    await page.route("**/api/license", async (route) => {
      if (route.request().method() !== "GET") { await route.fallback(); return; }
      await route.fulfill({ json: { plan: "team", seats: 12500, remoteAccess: true, expiresAt, reason: "valid", installationId: "inst-e2e" } });
    });
    await goToApp(page);
    const section = await openSettingsFromMenu(page, "people");
    const row = section.getByTestId("settings-plan-current");
    await expect(row).toContainText("12500 posti", { timeout: 15_000 });
    const expiry = section.getByTestId("settings-plan-expiry");
    await expect(expiry).toContainText("12 giorni");
    // Measured on the box, not read off textContent, which holds the whole
    // string whether it is visible or not.
    const m = await expiry.evaluate((el) => ({ truncated: el.scrollWidth > el.clientWidth, right: el.getBoundingClientRect().right }));
    expect(m.truncated).toBe(false);
    const box = (await row.boundingBox())!;
    expect(m.right).toBeLessThanOrEqual(box.x + box.width);

    await section.getByTestId("settings-plan-remove").click();
    const dialog = page.getByRole("dialog", { name: "Togli la licenza" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Annulla" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row).toContainText("12500 posti");
    await expect(section.getByTestId("settings-plan-remove")).toBeVisible();
  });

  test("USERMENU-06c: un comando apre il menu utente con il fuoco sulla prima riga, e l'ingranaggio del campanello porta a Notifiche", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-06" });
    await goToApp(page);
    const menu = page.getByTestId("profile-menu");
    await expect(async () => {
      await requestUserMenu(page);
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await expect(page.getByTestId("account-identity")).toBeFocused();
    await expect(page.locator('[data-testid="settings-panel"], [data-testid="topics-menu-settings"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await page.getByTestId("inbox-button").click();
    await expect(page.getByTestId("inbox-panel")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("notification-settings-button").click();
    await expect(page.getByTestId("settings-section-notifications")).toBeVisible({ timeout: 10_000 });
  });
});

test.describe("il menu e un modulo a metà", () => {
  test("USERMENU-06g: chiesto di nuovo col menu già aperto il fuoco torna sulla prima riga", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-06" });
    await goToApp(page);
    await openProfileMenu(page);
    await page.getByTestId("menu-version").focus();
    await requestUserMenu(page);
    await expect(page.getByTestId("account-identity")).toBeFocused();
    await expect(page.getByTestId("profile-menu")).toHaveCount(1);
  });

  test("USERMENU-06e: un gettone scritto a metà resta nel campo mentre il menu si apre e si richiude", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-06" });
    await goToApp(page);
    const section = await openSettingsFromMenu(page, "people");
    await section.getByTestId("settings-plan-paste").click();
    const field = section.getByTestId("settings-plan-token");
    await expect(field).toBeFocused();
    await page.keyboard.type("sk-typed-half");
    await requestUserMenu(page);
    await expect(page.getByTestId("account-identity")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("profile-menu")).toHaveCount(0);
    await expect(field).toHaveValue("sk-typed-half");
  });

  test("USERMENU-06i: dopo il comando il fuoco dato alla prima riga non viene ripreso da un cambio del menu", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-06" });
    await goToApp(page);
    const menu = page.getByTestId("profile-menu");
    await expect(async () => {
      await requestUserMenu(page);
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    const first = page.getByTestId("account-identity");
    await expect(first).toBeFocused();
    // A live change of the menu (a row that appears above, as a tail or a
    // banner would): the focus is where the person left it.
    await menu.evaluate((el) => {
      const row = document.createElement("button");
      row.dataset.testid = "late-row";
      row.textContent = "late";
      el.prepend(row);
    });
    await expect(page.getByTestId("late-row")).toHaveCount(1);
    // Two frames for the observer to have run.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(first).toBeFocused();
  });
});

test.describe("sul telefono", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("USERMENU-10b: a 390 il piano è scritto sulla pagina, e i suoi comandi sono da dito", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "USERMENU-10" });
    await goToApp(page);
    const section = await openSettingsFromMenu(page, "people");
    await expect(section.getByTestId("settings-plan-current")).toContainText("Piano gratuito", { timeout: 15_000 });
    const paste = section.getByTestId("settings-plan-paste");
    await paste.click();
    const field = section.getByTestId("settings-plan-token");
    await expect(field).toBeVisible();
    for (const [name, at] of [["paste", paste], ["field", field], ["activate", section.getByTestId("settings-plan-activate")], ["back", page.getByTestId("settings-back")]] as const) {
      expect(await at.evaluate((el) => el.getBoundingClientRect().height), name).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.getByTestId("settings-back").click();
    await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "index");
  });
});
