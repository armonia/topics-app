/**
 * A PAIRED DEVICE HELD TO WHAT IS SHARED (SETPAGE-16): chosen on the owner's
 * page, applied by the server. The phone is a real paired one, through the port
 * a phone uses, with its app open and a socket held: what it may read, write and
 * receive changes while it is there, without a reload.
 *
 * @covers SETPAGE-16
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_TUNNEL_BASE } from "./helpers/test-server";
import { openPlace } from "./helpers/settings-section";

hermetic(test);

/** Pairs a phone of the owner: approved with no other person's name, it is yours. */
async function ownPhone(api: APIRequestContext, name: string): Promise<{ id: string; cookie: { name: string; value: string } }> {
  const asked = await api.post(`${E2E_TUNNEL_BASE}/api/auth/pair/request`, { data: { name } });
  const { requestId, claim } = (await asked.json()) as { requestId: string; claim: string };
  const approved = await api.post(`${E2E_BASE}/api/auth/pair/approve`, { data: { requestId } });
  const { deviceId, role } = (await approved.json()) as { deviceId: string; role: string };
  expect(role).toBe("owner");
  // The server names a device after its browser: the name is given here, as a person does.
  expect((await api.patch(`${E2E_BASE}/api/auth/devices/${deviceId}`, { data: { name } })).ok()).toBe(true);
  const status = await api.get(`${E2E_TUNNEL_BASE}/api/auth/pair/status?requestId=${requestId}&claim=${claim}`);
  const [pair = ""] = (status.headers()["set-cookie"] ?? "").split(";");
  return { id: deviceId, cookie: { name: pair.slice(0, pair.indexOf("=")), value: pair.slice(pair.indexOf("=") + 1) } };
}

test("SETPAGE-16: the choice holds at once, on calls, on the open socket and on the phone's own screen", async ({ page, browser, request }) => {
  test.setTimeout(90_000);
  const stamp = Date.now();
  const mine = await createTopic(request, `Private ${stamp}`);
  const phone = await ownPhone(request, `Phone ${stamp}`);
  const headers = { Cookie: `${phone.cookie.name}=${phone.cookie.value}` };
  const asPhone = async (method: string, path: string, data?: unknown) => (await request.fetch(`${E2E_TUNNEL_BASE}${path}`, { method, headers, ...(data ? { data } : {}) })).status();

  const context = await browser.newContext({ baseURL: E2E_TUNNEL_BASE, viewport: { width: 390, height: 844 } });
  await context.addCookies([{ ...phone.cookie, url: E2E_TUNNEL_BASE }]);
  const there = await context.newPage();
  await there.goto(E2E_TUNNEL_BASE, { waitUntil: "domcontentloaded" });
  const listen = (where: Page) => where.evaluate(() => {
    const w = window as unknown as { heard: string[] };
    w.heard = [];
    new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws`).addEventListener("message", (e) => w.heard.push(String(e.data)));
  });
  const hears = async (where: Page, what: string) => (await where.evaluate(() => (window as unknown as { heard: string[] }).heard)).some((f) => f.includes(what));
  const socket = () => listen(there);
  const heard = (what: string) => hears(there, what);
  const rename = async () => { expect((await request.patch(`${E2E_BASE}/api/topics/${mine.id}`, { data: { name: `Private ${Math.random()}` } })).ok()).toBe(true); };

  try {
    // Paired as always: it may do everything.
    expect(await asPhone("GET", "/api/topics")).toBe(200);
    await socket();
    await expect.poll(() => heard('"welcome"')).toBe(true);
    await rename();
    await expect.poll(() => heard(mine.id)).toBe(true);
    // Nobody changes the device in their own hand.
    expect(await asPhone("PATCH", `/api/auth/devices/${phone.id}`, { access: "shared" })).toBe(403);

    await goToApp(page);
    await openPlace(page, "devices/devices");
    const row = page.getByTestId("settings-pane").getByTestId("device-row").filter({ hasText: `Phone ${stamp}` });
    await expect(row.getByTestId("device-access")).toHaveText(/Può tutto/);
    await row.getByTestId("device-access").click();
    await page.getByRole("option", { name: "Solo ciò che condividi" }).click();
    await expect(row.getByTestId("device-access")).toHaveText(/Solo ciò che condividi/);

    // Calls, files and media: what is not shared is refused, and so is taking the power back.
    for (const [method, path, data] of [
      ["GET", "/api/topics"], ["GET", `/api/topics/${mine.id}/messages`], ["GET", "/api/app-settings"], ["GET", "/api/terminals"],
      ["GET", "/preview/etc/hosts"], ["GET", "/uploads/any.png"], ["GET", "/media/any.png"],
      ["POST", "/api/topics", { name: "no" }], ["PATCH", `/api/auth/devices/${phone.id}`, { access: "full" }],
    ] as const) expect(await asPhone(method, path, data), `${method} ${path}`).toBe(403);
    // Its own screen follows, with no reload: what is shared with it, and there is nothing yet.
    await expect(there.getByTestId("sidebar-search-toggle")).toHaveCount(0);
    await expect(there.locator("body")).not.toContainText("Private", { timeout: 15_000 });
    // The socket it had is closed, and a new one hears nothing of what is not shared.
    await socket();
    await expect.poll(() => heard('"welcome"')).toBe(true);
    // The owner's own socket is the clock: once it has the change, the phone had its turn.
    await listen(page);
    await expect.poll(() => hears(page, '"welcome"')).toBe(true);
    await rename();
    await request.patch(`${E2E_BASE}/api/topics/${mine.id}`, { data: { name: "Private again" } });
    await expect.poll(() => hears(page, "Private again")).toBe(true);
    expect(await heard(mine.id), "a chat nobody shared went down the wire").toBe(false);

    await row.getByTestId("device-access").click();
    await page.getByRole("option", { name: "Può tutto" }).click();
    await expect(row.getByTestId("device-access")).toHaveText(/Può tutto/);
    expect(await asPhone("GET", "/api/topics")).toBe(200);
  } finally {
    await context.close();
    await request.delete(`${E2E_BASE}/api/auth/devices/${phone.id}`);
    await request.delete(`${E2E_BASE}/api/topics/${mine.id}`);
  }
});

test("SETPAGE-16b: at 390 the choice is under «⋯», with the one in force ticked", async ({ page, request }) => {
  const stamp = Date.now();
  const phone = await ownPhone(request, `Phone ${stamp}`);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await goToApp(page);
    await openPlace(page, "devices/devices");
    const row = page.getByTestId("settings-pane").getByTestId("device-row").filter({ hasText: `Phone ${stamp}` });
    await expect(row.getByTestId("device-access")).toHaveCount(0);
    const more = row.getByTestId("device-more").getByRole("button");
    await more.click();
    await expect(page.getByRole("menuitemradio", { name: "Può tutto" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("menuitemradio", { name: "Solo ciò che condividi" }).click();
    await more.click();
    await expect(page.getByRole("menuitemradio", { name: "Solo ciò che condividi" })).toHaveAttribute("aria-checked", "true");
  } finally {
    await request.delete(`${E2E_BASE}/api/auth/devices/${phone.id}`);
  }
});
