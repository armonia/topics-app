/**
 * The panels that used to place themselves by hand, on the app's `Menu`; the
 * choices, on the house's `Select`; and the empty panes in the app's language.
 *
 * @covers MENU-04
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { cleanupAll, createTopic, resetPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const NAME = "Preparare il preventivo";
const topics: string[] = [];

test.beforeAll(async ({ request }) => { topics.push((await createTopic(request, NAME, { provider: "claude-code" })).id); });
test.afterAll(async ({ request }) => { await cleanupAll(request, { topics }); });
test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-04" });
  await resetPaneStore(request, topics);
});

const shot = async (page: Page, name: string) => {
  if (process.env.KIT_SHOTS) await page.screenshot({ path: `${process.env.KIT_SHOTS}/${name}.png` });
};
/** An empty chat centres its composer once its messages have answered. */
async function settledComposer(page: Page): Promise<Locator> {
  const field = page.getByRole("textbox", { name: /Campo del messaggio/ }).first();
  await expect(field).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Comincia una conversazione").first()).toBeVisible({ timeout: 15_000 });
  let last = -1;
  await expect.poll(async () => {
    const y = Math.round((await field.boundingBox())!.y);
    const still = y === last;
    last = y;
    return still;
  }, { intervals: [250] }).toBe(true);
  return field;
}
const layoutWidth = (l: Locator) => l.evaluate((el) => (el as HTMLElement).offsetWidth);
const insideWindow = (l: Locator) => l.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
});

for (const width of [1440, 375]) {
  test(`MENU-04: how much a chat may do alone, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await goToApp(page);
    if (width < 768) await page.getByRole("treeitem", { name: NAME }).click();
    // The first press in a pane brings it to the front, and its composer takes the focus.
    await (await settledComposer(page)).click();
    const trigger = page.getByTestId("composer-autonomy").last();
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.click();
    const panel = page.getByTestId("composer-autonomy-panel");
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute("role", "menu");
    if (width === 1440) {
      expect(await layoutWidth(panel)).toBe(320);
      const above = await page.evaluate(() => document.querySelector('[data-testid="composer-autonomy-panel"]')!.getBoundingClientRect().bottom);
      expect(above).toBeLessThanOrEqual((await trigger.boundingBox())!.y);
      await expect(panel.getByRole("menuitemradio", { checked: true })).toBeFocused();
    }
    expect(await insideWindow(panel)).toBe(true);
    await shot(page, `autonomia-${width}`);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  });

  test(`MENU-04b: the list a field drives stays by its field, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await goToApp(page);
    if (width < 768) await page.getByRole("treeitem", { name: NAME }).click();
    const field = await settledComposer(page);
    await field.click();
    await field.pressSequentially("/");
    const list = page.getByTestId("slash-menu");
    await expect(list).toBeVisible();
    // As wide as the form it completes, above it, and never a sheet over it.
    const form = page.locator("form").filter({ has: field });
    await expect.poll(async () => Math.abs((await layoutWidth(list)) - (await form.boundingBox())!.width)).toBeLessThanOrEqual(2);
    expect((await list.boundingBox())!.y + (await list.boundingBox())!.height).toBeLessThanOrEqual((await field.boundingBox())!.y);
    expect(await insideWindow(list)).toBe(true);
    await expect(field).toBeFocused();
    await shot(page, `comandi-${width}`);
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(field).toBeFocused();
  });
}

test("MENU-04c: the welcome is in the app's language", async ({ page, request }) => {
  await resetPaneStore(request, []);
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  const welcome = page.getByTestId("grid-welcome");
  await expect(welcome).toContainText("Benvenuto in Topics", { timeout: 15_000 });
  await expect(welcome).toContainText("Scegli una chat per iniziare");
  await shot(page, "benvenuto-1440");
});

test("MENU-04d: whose device it is, picked from the house's select", async ({ page }) => {
  const approved: unknown[] = [];
  await page.route("**/api/auth/pair/pending", (r) => r.fulfill({ json: { requests: [{ id: "r1", name: "iPhone", code: "123456" }] } }));
  await page.route("**/api/auth/devices", (r) => r.fulfill({ json: { devices: [], people: [
    { id: "p1", name: "Anna Verdi", owner: false, isOwner: false, role: "guest" }, { id: "p2", name: "Luca Neri", owner: false, isOwner: false, role: "guest" }] } }));
  await page.route("**/api/auth/pair/approve", (r) => { approved.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true } }); });
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  const card = page.getByTestId("pair-request-card");
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole("button", { name: "È di un'altra persona" }).click();
  const pick = card.getByRole("combobox", { name: "Scegli una persona esistente" });
  await expect(pick).toBeFocused();
  await pick.click();
  const list = page.getByRole("listbox", { name: "Scegli una persona esistente" });
  await expect(list).toBeVisible();
  expect(await insideWindow(list)).toBe(true);
  await shot(page, "di-chi-e-1440");
  await list.getByRole("option", { name: "Luca Neri" }).click();
  await expect(pick).toContainText("Luca Neri");
  await card.getByTestId("pair-approve-guest").click();
  await expect.poll(() => JSON.stringify(approved)).toContain("p2");
});

test("MENU-04e: the level of an access, picked inside the share panel", async ({ page, request }) => {
  const created = await request.post(`${E2E_BASE}/api/boards/_none/tasks`, { data: { text: "Rivedere il preventivo" } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const task = (await created.json()) as { id: string; projectId?: string };
  const saved: Array<{ level?: string }> = [];
  await page.route("**/api/auth/shares**", (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: { shares: [{ subjectType: "person", subjectId: "p1", name: "Anna Verdi", sharedAt: 1, level: "read" }] } });
    saved.push(r.request().postDataJSON() as { level?: string });
    return r.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/auth/subjects", (r) => r.fulfill({ json: { subjects: [] } }));
  await page.route("**/api/auth/share-links**", (r) => r.fulfill({ json: { links: [] } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  try {
    await page.goto(`/task/${task.id}`);
    await page.getByTestId("share-control").first().click({ timeout: 20_000 });
    const panel = page.getByTestId("share-panel");
    await expect(panel).toBeVisible();
    await panel.getByRole("combobox", { name: "Livello di accesso per Anna Verdi" }).click();
    const list = page.getByRole("listbox", { name: "Livello di accesso per Anna Verdi" });
    await expect(list).toBeVisible();
    await shot(page, "livello-1440");
    await list.getByRole("option").last().click();
    await expect.poll(() => saved.at(-1)?.level).toBe("edit");
    await expect(panel, "choosing a level does not close the panel").toBeVisible();
  } finally {
    await request.delete(`${E2E_BASE}/api/boards/_none/tasks/${task.id}`).catch(() => {});
  }
});
