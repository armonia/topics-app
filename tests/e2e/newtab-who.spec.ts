/**
 * NEWTAB-ARC-05e: the model chosen beside the field is the one of the chat.
 *
 * The row that starts a chat names who answers it. What is chosen there has to
 * be on the chat when the server makes it, before its first turn, with the words
 * already written; and it is for that chat alone.
 *
 * @covers NEWTAB-ARC-05
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { goToApp } from "./helpers";
import { closeAllBrowserContexts, createTopic, deleteTopic, fetchTopic, resetPaneStore, resetProjectPanes, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { recordChat } from "./helpers/newtab-field";
import { hermetic } from "./fixtures/hermetic";
import { bringTabForward } from "./helpers/tab-front";

hermetic(test);

const TEXT = "scrivi la lettera al fornitore, con calma";
let first = "";
const born: string[] = [];

test.beforeEach(async ({ request }) => {
  first = (await createTopic(request, `E2E-Who-${Date.now()}`)).id;
  await resetPaneStore(request, [first]);
});
test.afterEach(async ({ request }) => {
  await closeAllBrowserContexts(request);
  for (const id of [first, ...born.splice(0)]) await deleteTopic(request, id).catch(() => {});
});

/** The chats made from here on: what was asked, and what the server answered. */
function recordBirths(page: Page) {
  const seen: { asked: Record<string, unknown>; id: string }[] = [];
  page.on("response", async (r) => {
    if (r.request().method() !== "POST" || new URL(r.url()).pathname !== "/api/topics") return;
    const { id } = (await r.json()) as { id: string };
    born.push(id);
    seen.push({ asked: r.request().postDataJSON(), id });
  });
  return seen;
}

/** Another model and another effort than the row's, from the keyboard door. */
async function chooseWho(page: Page, scope: Locator): Promise<{ model: string; name: string }> {
  const field = scope.getByTestId("browser-new-tab-input");
  await field.fill(TEXT);
  const rest = scope.getByTestId("new-tab-who");
  await expect(rest).toBeVisible({ timeout: 15_000 });
  const before = (await rest.innerText()).trim();
  await field.press("Tab");
  const panel = page.getByTestId("session-profile-panel");
  await expect(panel).toBeVisible({ timeout: 10_000 });
  const rows = panel.locator('[data-testid="model-row"][data-provider="claude-code"]:not([aria-disabled="true"])');
  await expect(rows.first()).toBeVisible();
  const other = rows.filter({ hasNotText: before }).first();
  const model = (await other.getAttribute("data-model"))!;
  await other.click();
  const pill = scope.getByTestId("session-profile-pill");
  await expect(pill).toHaveAttribute("data-model", model);
  const name = (await scope.getByTestId("session-profile-pill-label").innerText()).trim();
  expect(name, "the row names the one chosen").not.toBe(before);
  await expect(field, "the words are still there").toHaveValue(TEXT);
  await expect(panel).toBeHidden();
  return { model, name };
}

async function expectBorn(page: Page, births: ReturnType<typeof recordBirths>, chat: { sent: string[] }, model: string) {
  await expect.poll(() => births.length, { timeout: 15_000 }).toBe(1);
  expect(births[0].asked, "in the request that makes it, not after the first turn").toMatchObject({ provider: "claude-code", model });
  await expect.poll(() => chat.sent.length).toBe(1);
  expect(chat.sent[0]).toContain(TEXT);
  await expect(page.locator('[data-testid="session-profile-pill"]:visible').last(), "the chat's own selector agrees").toHaveAttribute("data-model", model, { timeout: 15_000 });
  const saved = (await fetchTopic(page.request, births[0].id)) as { model?: string; provider?: string } | null;
  expect({ provider: saved?.provider, model: saved?.model }).toEqual({ provider: "claude-code", model });
  expect(await page.evaluate(() => localStorage.getItem("providerOverride:last")), "for this chat alone").toBeNull();
}

test("from ⌘K the chat is born with the model chosen on its row", async ({ page }) => {
  const births = recordBirths(page);
  const chat = await recordChat(page);
  await goToApp(page);
  await page.keyboard.press("Meta+k");
  const over = page.getByTestId("command-palette");
  const { model } = await chooseWho(page, over);
  await over.getByTestId("browser-new-tab-input").press("Enter");
  await expect(over).toHaveCount(0);
  await expectBorn(page, births, chat, model);
});

test("from ⌘K an empty chat already open takes the model chosen, not its own", async ({ page }) => {
  const births = recordBirths(page);
  const chat = await recordChat(page);
  await goToApp(page);
  await page.keyboard.press("Meta+k");
  await page.getByTestId("command-palette").getByTestId("new-tab-create-new-chat").click();
  await expect(page.locator('[data-testid="chat-input-area"] textarea:visible')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("Meta+k");
  const over = page.getByTestId("command-palette");
  const { model } = await chooseWho(page, over);
  await over.getByTestId("browser-new-tab-input").press("Enter");
  await expectBorn(page, births, chat, model);
});

test("from ⌘N the tab becomes the chat with the model chosen", async ({ page }) => {
  const births = recordBirths(page);
  const chat = await recordChat(page);
  await goToApp(page);
  await page.keyboard.press("Meta+n");
  const tab = page.locator('[data-testid="browser-new-tab"]:visible');
  const { model } = await chooseWho(page, tab);
  await tab.getByTestId("browser-new-tab-input").press("Enter");
  await expectBorn(page, births, chat, model);
});

test("from a new tab of a project the chat is born there with the model chosen", async ({ page, request }) => {
  const dir = canonicalTmpDir("e2e-newtab-who");
  mkdirSync(dir, { recursive: true });
  const blank = `who-${Date.now()}`;
  try {
    await resetProjectPanes(request, dir);
    await seedProjectInnerPanes(request, dir, [{ id: `browser:${blank}`, type: "browser", title: "" }]);
    await seedProjectPane(request, dir);
    const births = recordBirths(page);
    const chat = await recordChat(page);
    await goToApp(page);
    await bringTabForward(page.locator(`[data-pane-id="project:${encodeURIComponent(dir)}"]`).first());
    const scope = page.locator(`[data-browser-pane="${blank}"]`);
    const { model } = await chooseWho(page, scope);
    await scope.getByTestId("browser-new-tab-input").press("Enter");
    await expectBorn(page, births, chat, model);
    expect(births[0].asked.projectPath).toBe(dir);
  } finally { removeTmpDir(dir); }
});

test("after the choice the caret is back on the words", async ({ page }) => {
  await goToApp(page);
  await page.keyboard.press("Meta+k");
  const over = page.getByTestId("command-palette");
  await chooseWho(page, over);
  await expect(over.getByTestId("browser-new-tab-input")).toBeFocused();
  await page.keyboard.type("!");
  await expect(over.getByTestId("browser-new-tab-input")).toHaveValue(`${TEXT}!`);
});

test("with nothing written the empty chat waits with the model chosen", async ({ page }) => {
  await goToApp(page);
  await page.keyboard.press("Meta+k");
  const over = page.getByTestId("command-palette");
  await over.getByTestId("new-tab-who").click();
  const rows = page.getByTestId("session-profile-panel").locator('[data-testid="model-row"][data-provider="claude-code"]:not([aria-disabled="true"])');
  const before = await over.getByTestId("session-profile-pill").getAttribute("data-model");
  const other = rows.locator(`xpath=self::*[@data-model!="${before}"]`).first();
  const model = (await other.getAttribute("data-model"))!;
  await other.click();
  await expect(over.getByTestId("session-profile-pill")).toHaveAttribute("data-model", model);
  await over.getByTestId("new-tab-create-new-chat").click();
  await expect(over).toHaveCount(0);
  await expect(page.locator('[data-testid="chat-input-area"] [data-testid="session-profile-pill"]:visible')).toHaveAttribute("data-model", model, { timeout: 15_000 });
});

for (const [device, width, height] of [["a computer", 1440, 900], ["a phone", 390, 844]] as const) {
  test(`on ${device} Escape closes the models and nothing else`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await goToApp(page);
    await page.keyboard.press("Meta+k");
    const over = page.getByTestId("command-palette");
    const field = over.getByTestId("browser-new-tab-input");
    // Where there is no room the key hints go first: at 390 they cut the name beside them.
    await expect(over.getByTestId("new-tab-create")).toBeVisible();
    expect(await over.getByTestId("new-tab-create").locator("[role=option] .truncate").evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent))).toEqual([]);
    await field.fill(TEXT);
    await expect(over.getByTestId("new-tab-who")).toBeVisible();
    const tallOf = async (id: string) => (await over.getByTestId(id).boundingBox())?.height;
    if (width < 768) expect(await tallOf("new-tab-who"), "a finger tall, before the models were ever opened").toBe(44);
    // The other control on the line never takes the focus on the way: its tip covered the panel.
    await page.evaluate(() => {
      const w = window as unknown as { __through: string[] };
      w.__through = [];
      document.addEventListener("focusin", (e) => { w.__through.push((e.target as HTMLElement).dataset.testid ?? ""); });
    });
    await field.press("Tab");
    const panel = page.getByTestId("session-profile-panel");
    await expect(panel).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __through: string[] }).__through)).not.toContain("new-tab-project");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(field, "the words are still there").toHaveValue(TEXT);
    await expect(field).toBeFocused();
    if (width < 768) expect(await tallOf("session-profile-pill"), "and after").toBe(44);
    // The same for the project's panel, on the same line.
    await over.getByTestId("new-tab-project").click();
    await expect.poll(() => page.locator("[data-popover]:visible, [role=dialog]:visible").count()).toBeGreaterThan(1);
    await page.keyboard.press("Escape");
    await expect(field).toHaveValue(TEXT);
    await page.keyboard.press("Escape");
    await expect(over, "the next one closes the field").toHaveCount(0);
  });
}
