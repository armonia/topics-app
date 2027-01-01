/**
 * «DEVICES» ON THE SETTINGS PAGE (openspec settings, SETPAGE-11).
 *
 * Devices, machines and logins are faked at the routes, and every gesture is
 * read back from what the fake server holds afterwards. The hub is the fake one,
 * up for real: a hub known to be down is not asked (HUBBR-04).
 *
 * @covers SETPAGE-11, SETPAGE-16, USERMENU-04
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { openDeviceMenu, pickInDeviceMenu } from "./helpers/device-menu";
import { goToApp } from "./helpers";
import { json, measureSection, openPlace, WIDTHS } from "./helpers/settings-section";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const HOUR = 3_600_000;

let hub: FakeHub;
test.beforeAll(async () => {
  hub = await startFakeHub([], { quiet: true });
  hub.answersOverride = { machines: [{ id: "cloud1", name: "Server di prova", local: false, on: true, kind: "cloud", state: "acceso", level: 0, spend: { eur: 25, cap: 100, warn: 80, over: false }, lines: ["25,00 € spesi"] }] };
});
test.afterAll(async () => { await hub?.close(); });

interface Device { id: string; name: string; revokedAt: number | null; connected: boolean; current: boolean; lastSeenAt: number; firstIp: string; userAgent: string | null; role: "owner" | "guest"; access: "full" | "shared"; person: { id: string; name: string } }

async function stage(page: Page, options: { devices?: "ok" | "empty" | "broken" } = {}) {
  const owner = { id: "p1", name: "Anna Prova" };
  const device = (id: string, name: string, extra: Partial<Device> = {}): Device => ({ id, name, role: "owner", access: "full", revokedAt: null, connected: false, current: false, lastSeenAt: Date.now() - 3 * HOUR, firstIp: "192.168.1.4", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1", person: owner, ...extra });
  const state = {
    broken: options.devices === "broken",
    devices: options.devices === "empty" ? [] : [
      device("d1", "iPhone", { connected: true }),
      device("d2", "iPad in cucina con un nome davvero molto lungo che non ci sta in una riga sola", { role: "guest", access: "shared" }),
      device("d3", "Tablet vecchio", { revokedAt: Date.now() - 48 * HOUR }),
    ],
    moved: "" as string,
    paired: "" as string,
    renewed: 0,
    rows: [{ id: "c1", name: "Token di prova", kind: "cli-token", status: "needs-person", expiresAt: null, lastCheckAt: new Date(Date.now() - HOUR).toISOString(), account: null, usedBy: null }],
  };
  // The name of the computer comes from the server that runs the tests: its real one stays out of the pictures.
  await page.route("**/api/auth/session", async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...await answer.json(), installationName: "Computer di prova" } });
  });
  await page.route("**/api/auth/devices**", async (route) => {
    const request = route.request();
    if (state.broken) return route.fulfill(json({ error: "boom" }, 500));
    const id = new URL(request.url()).pathname.split("/")[4];
    if (request.method() === "GET") {
      return route.fulfill(json({ thisComputer: { name: "x", current: true }, people: [{ id: "p1", name: "Anna Prova", owner: true }, { id: "p2", name: "Bruno Prova", owner: false }], devices: state.devices }));
    }
    const found = state.devices.find((d) => d.id === id)!;
    if (request.method() === "DELETE") found.revokedAt = Date.now();
    else {
      const body = request.postDataJSON() as { name?: string; personId?: string };
      if (body.name) found.name = body.name;
      if (body.personId) { state.moved = body.personId; found.person = { id: body.personId, name: "Bruno Prova" }; }
    }
    return route.fulfill(json({ ok: true }));
  });
  const machine = (id: string, name: string, baseUrl: string | null, status: string) => ({ id, name, hostname: name, arch: "arm64", platform: "darwin", daemonVersion: "1", status, lastHeartbeatAt: new Date(Date.now() - 5 * HOUR).toISOString(), lastSeenAt: new Date().toISOString(), acknowledgedWarnings: {}, baseUrl, slots: 2 });
  await page.route("**/api/machines", (route) => route.fulfill(json({ machines: [machine("local", "Computer di prova", null, "online"), machine("n1", "Gruppo 1", "https://gruppo1.example:3333", "offline")] })));
  await page.route("**/api/machines/overview", (route) => route.fulfill(json({ machines: [], providers: [] })));
  await page.route("**/api/machines/n1", (route) => route.fulfill(json({ ok: true })));
  await page.route("**/api/nodes/delegated-requests", (route) => route.fulfill(json({ requests: [{ id: "r1", purpose: "catalog", state: "pending", code: "482915", originName: "Portatile di Bruno Prova", expiresAt: Date.now() + HOUR }] })));
  await page.route("**/api/machines/pair", async (route) => {
    state.paired = (route.request().postDataJSON() as { baseUrl: string }).baseUrl;
    await route.fulfill(json({ error: "bad address", code: "bad_address" }, 400));
  });
  await page.route("**/api/connections", (route) => route.fulfill(json({ connections: state.rows })));
  await page.route("**/api/connection-requests", (route) => route.fulfill(json({ requests: [] })));
  await page.route("**/api/connections/c1/renew", (route) => {
    state.renewed += 1;
    state.rows = [{ ...state.rows[0]!, status: "valid" }];
    return route.fulfill(json({ connection: state.rows[0] }));
  });
  // The server reads the hub by itself: the page asks it only once it knows the hub answers.
  await expect.poll(async () => (await (await page.request.get(`${E2E_BASE}/api/hub-live`)).json()).pace?.data !== undefined, { timeout: 20_000 }).toBe(true);
  return state;
}

const row = (page: Page, name: string) => page.getByTestId("settings-pane").getByTestId("device-row").filter({ hasText: name });

test("SETPAGE-11a: rename, move, revoke with the question, and the revoked keep their date", async ({ page }) => {
  const state = await stage(page);
  await goToApp(page);
  await openPlace(page, "devices/devices");
  await expect(page.getByTestId("settings-this-device").getByTestId("device-name")).toHaveText("Computer di prova");
  const phone = row(page, "iPhone");
  await expect(phone.getByTestId("device-kind")).toHaveText("Safari, iOS");
  await expect(phone).not.toContainText("192.168");
  await expect((await openDeviceMenu(phone)).getByRole("menuitem", { name: "Primo accesso da 192.168.1.4" })).toBeVisible();
  await page.keyboard.press("Escape");

  await pickInDeviceMenu(phone, "Rinomina");
  const field = page.getByTestId("device-rename-field");
  await field.fill("Telefono di Anna Prova");
  await field.press("Enter");
  await expect(row(page, "Telefono di Anna Prova")).toBeVisible();
  expect(state.devices[0]!.name).toBe("Telefono di Anna Prova");

  await row(page, "Telefono di Anna Prova").getByTestId("device-more").getByRole("button").click();
  await expect(page.getByRole("menuitemradio", { name: "Anna Prova (tu)" })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: "Bruno Prova" }).click();
  await expect.poll(() => state.moved).toBe("p2");

  await row(page, "Telefono di Anna Prova").getByTestId("device-revoke").click();
  await expect(page.getByTestId("device-revoke-cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("device-revoke-cancel")).toHaveCount(0);
  await row(page, "Telefono di Anna Prova").getByTestId("device-revoke").click();
  await page.getByTestId("device-revoke-confirm").click();
  await page.getByTestId("devices-revoked-level").click();
  await expect(page.getByTestId("device-revoked-row").filter({ hasText: "Telefono di Anna Prova" })).toBeVisible();

  await page.getByTestId("settings-device-connect").click();
  await expect(page.getByTestId("device-connect-steps")).toBeVisible();
});

test("SETPAGE-11e: on a phone Revoke is in the row's menu, and asks the same way", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await stage(page);
  await goToApp(page);
  await openPlace(page, "devices/devices");
  const phone = row(page, "iPhone");
  await expect(phone.getByTestId("device-revoke")).toHaveCount(0);
  // State and menu stand on the line of the name, not under it.
  const [name, more] = await Promise.all([phone.getByTestId("device-name").boundingBox(), phone.getByTestId("device-more").boundingBox()]);
  expect(more!.y).toBeLessThan(name!.y + name!.height);
  await pickInDeviceMenu(phone, "Revoca");
  await expect(page.getByTestId("device-revoke-cancel")).toBeFocused();
  await page.getByTestId("device-revoke-confirm").click();
  await expect.poll(() => state.devices[0]!.revokedAt).not.toBeNull();
});

test("SETPAGE-11b: this one, the machines and the logins each open by address and do their gesture", async ({ page }) => {
  const state = await stage(page);
  await goToApp(page);
  await openPlace(page, "devices/thisDevice");
  await expect(page.getByTestId("settings-this-device")).toContainText("Topics");

  await openPlace(page, "devices/machines");
  await expect(page.getByTestId("remote-node-request")).toContainText("482915");
  await expect(page.getByTestId("hub-machine-row")).toContainText("25%");
  await expect(page.getByTestId("settings-page-nodes")).not.toContainText("€");
  await page.getByTestId("settings-machine-add").click();
  await page.getByTestId("node-pair-url").fill("https://studio.example:3333");
  await page.getByTestId("node-pair-url").press("Enter");
  await expect(page.getByTestId("node-pair-error")).toBeVisible();
  expect(state.paired).toBe("https://studio.example:3333");

  await openPlace(page, "devices/accesses");
  await page.getByTestId("connection-renew").click();
  await expect(page.getByTestId("connection-row")).toHaveAttribute("data-status", "valid");
  expect(state.renewed).toBe(1);
});

test("SETPAGE-11c: an empty list says what to do, a list that cannot be read offers Retry", async ({ page }) => {
  const state = await stage(page, { devices: "broken" });
  await goToApp(page);
  await openPlace(page, "devices/devices");
  await expect(page.getByTestId("devices-retry")).toBeVisible();
  state.broken = false;
  state.devices = [];
  await page.getByTestId("devices-retry").click();
  await expect(page.getByTestId("devices-none")).toBeVisible();
});

for (const [width, height] of WIDTHS) {
  test(`SETPAGE-11d: at ${width} nothing scrolls sideways and axe finds nothing`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height });
    await stage(page);
    await goToApp(page);
    await measureSection(page, "devices", width, async () => {
      await expect(page.getByTestId("connection-row")).toBeVisible();
      await expect(page.getByTestId("hub-machine-row")).toBeVisible();
    });
  });
}

test("SETPAGE-16c: the choice of a device, open, at every width", async ({ page }) => {
  await stage(page);
  await goToApp(page);
  for (const [width, height] of [[1440, 900], [834, 1112], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await openPlace(page, "devices/devices");
    const held = row(page, "iPad in cucina");
    if (width === 390) {
      await openDeviceMenu(held);
      await expect(page.getByRole("menuitemradio", { name: "Solo ciò che condividi" })).toHaveAttribute("aria-checked", "true");
    } else {
      await expect(held.getByTestId("device-access")).toHaveText(/Solo ciò che condividi/);
      await held.getByTestId("device-access").click();
      await expect(page.getByRole("option", { name: "Può tutto" })).toBeVisible();
    }
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: `test-results/visual-proof/settings-access-${scheme}-${width}.png` });
    }
    await page.keyboard.press("Escape");
  }
});
