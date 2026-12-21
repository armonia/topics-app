/**
 * "New topic": ONE empty new chat at a time, always with the focus.
 *
 * Reported on card 93647b59: the first new chat did not show up, the second
 * click showed both, and an empty new chat must be unique so empty ones do
 * not pile up.
 *
 * The path measured is the one that was reported: the sidebar's «New» menu,
 * then «New Chat», with the mouse. `draft-pane-lifecycle.spec.ts` covers the
 * same rules through ⌘T, which never goes through a menu, and that is exactly
 * why it stayed green: the menu unmounts with the keyboard focus inside it, so
 * when the second request REUSES the empty draft already in front (nothing
 * changes in React, the composer's focus effect never runs) the focus fell on
 * <body> and the first key typed went nowhere.
 *
 *   (a) first click: the chat appears at once and its field has the focus;
 *   (b) second click while it is still empty: no second chat, focus on it;
 *   (c) switching tab: the empty one goes away by itself;
 *   (d) after the first message it is a real chat, and the next click opens
 *       a new one;
 *   (e) project: two clicks on the project row's «+» → ONE new chat, with the
 *       focus in its field;
 *   (f) project: «New Chat» of the project's tab bar, then another tab → the
 *       empty one goes away and the server keeps no extra topic;
 *   (g) no project: new chat, a click in the field (nothing typed), another
 *       tab → it goes away (touching it does not make it «yours»);
 *   (h) new chat with text typed but not sent, another tab → it stays.
 *
 * @covers LAYOUT-02
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { goToApp, ensureTopicVisible } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { mkdirSync, writeFileSync } from "node:fs";
import { mockChatStream, unmockChatStream } from "./helpers/sse-helpers";
import { hermetic } from "./fixtures/hermetic";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

/** The sidebar header's «New» menu → «New Chat», clicked like a person does. */
async function clickNewChat(page: Page) {
  await page.getByTestId("pane-add-menu-trigger").first().click();
  await page.getByTestId("pane-add-menu-new-chat").first().click();
}

/** Tabs of chats that are still drafts (`draft:<uuid>`), i.e. never sent. */
function draftTabs(page: Page) {
  return page.locator('[data-testid="panel-tab-bar"] [data-pane-id^="draft:"]');
}

const draftComposer = (page: Page) =>
  page.getByRole("textbox", { name: /Campo del messaggio per New Chat/ });

test.describe("Nuovo topic · una sola chat vuota", () => {
  let topicId = "";
  const topicName = `Single Draft Host ${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    topicId = (await createTopic(request, topicName)).id;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  /** The app with the host chat open, nothing on top. Returns its tab. */
  async function openHost(page: Page) {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await ensureTopicVisible(page, new RegExp(topicName));
    const hostTab = page
      .locator('[data-testid="panel-tab-bar"]')
      .first()
      .getByText(new RegExp(topicName))
      .first();
    await expect(hostTab).toBeVisible({ timeout: 10_000 });
    return hostTab;
  }

  /** (a) as a step: one click, one draft, in front, with the caret. */
  async function newChatAppearsFocused(page: Page): Promise<string> {
    await clickNewChat(page);
    await expect(draftTabs(page)).toHaveCount(1, { timeout: 5_000 });
    await expect(draftComposer(page)).toBeVisible({ timeout: 5_000 });
    await expect(draftComposer(page)).toBeFocused({ timeout: 5_000 });
    return (await draftTabs(page).first().getAttribute("data-pane-id"))!;
  }

  test("(a) il clic su Nuovo topic mostra subito la chat, col fuoco", async ({ page }) => {
    await openHost(page);
    await newChatAppearsFocused(page);
    // The focus is real: what is typed lands in the new chat.
    await page.keyboard.type("x");
    await expect(draftComposer(page)).toHaveValue("x");
  });

  test("(s) scatti della chat nuova a 1440 e a 390", async ({ page }, testInfo) => {
    await openHost(page);
    await newChatAppearsFocused(page);
    // Evidence for the reviewer: outline the new chat where it is listed, so the
    // shot reads at a glance. Styling only, nothing is asserted on it.
    const mark = () =>
      page.evaluate(() => {
        for (const el of document.querySelectorAll<HTMLElement>('[data-pane-id^="draft:"]')) {
          el.style.outline = "3px solid #f43f5e";
          el.style.outlineOffset = "-3px";
        }
      });
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await expect(draftComposer(page)).toBeVisible({ timeout: 5_000 });
      await mark();
      await page.screenshot({ path: testInfo.outputPath(`new-chat-${size.width}.png`) });
    }
  });

  test("(b) il secondo clic con la prima ancora vuota non ne crea un'altra e lascia il fuoco su quella", async ({ page }) => {
    await openHost(page);
    const first = await newChatAppearsFocused(page);
    await clickNewChat(page);
    await expect(draftComposer(page)).toBeFocused({ timeout: 5_000 });
    await expect(draftTabs(page)).toHaveCount(1);
    await expect(draftTabs(page).first()).toHaveAttribute("data-pane-id", first);
    await page.keyboard.type("x");
    await expect(draftComposer(page)).toHaveValue("x");
  });

  test("(c) cambiando tab la chat vuota sparisce", async ({ page }) => {
    const hostTab = await openHost(page);
    await newChatAppearsFocused(page);
    // A draft looked at for less than DRAFT_MIN_LOOKED_AT_MS was never left,
    // by design (the focus of a pane just born bounces). So no stopwatch here:
    // leave it, and if it is still there it was too soon - go back to it with
    // a plain click on its tab (a click on the TAB does not make it «touched»,
    // a double click would) and leave it again.
    await expect(async () => {
      if ((await draftTabs(page).count()) > 0) await draftTabs(page).first().click();
      await hostTab.click();
      await expect(draftTabs(page)).toHaveCount(0, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    // Gone, not hidden: the host is in front and no draft composer is mounted.
    await expect(draftComposer(page)).toHaveCount(0);
  });

  test("(d) dopo il primo messaggio il clic successivo crea una chat nuova", async ({ page }) => {
    await openHost(page);
    const first = await newChatAppearsFocused(page);
    await mockChatStream(page, { chunks: ["ok"], userMessage: "primo messaggio" });
    await page.keyboard.type("primo messaggio");
    await page.keyboard.press("Enter");
    // Promoted: the draft became a real topic, no draft is left.
    await expect(draftTabs(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByText("primo messaggio").first()).toBeVisible({ timeout: 10_000 });

    const second = await newChatAppearsFocused(page);
    expect(second).not.toBe(first);
    await expect(draftComposer(page)).toHaveValue("");
    await unmockChatStream(page);
  });

  test("(g) senza progetto: un clic nel campo, senza scrivere, e cambio tab → sparisce", async ({ page }) => {
    const hostTab = await openHost(page);
    await newChatAppearsFocused(page);
    await draftComposer(page).click();
    await expect(async () => {
      if ((await draftTabs(page).count()) > 0) await draftTabs(page).first().click();
      await hostTab.click();
      await expect(draftTabs(page)).toHaveCount(0, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expect(draftComposer(page)).toHaveCount(0);
  });

  test("(h) chat nuova con testo non inviato, cambio tab → resta", async ({ page }) => {
    const hostTab = await openHost(page);
    await newChatAppearsFocused(page);
    await page.keyboard.type("lavoro non inviato");
    await expect(draftComposer(page)).toHaveValue("lavoro non inviato");
    await hostTab.click();
    // Longer than the close delay plus the look guard: if it were going, it would be gone.
    await page.evaluate(() => new Promise((r) => setTimeout(r, 2_000)));
    await expect(draftTabs(page)).toHaveCount(1);
  });
});

const PROJECT_PATH = canonicalTmpDir("e2e-new-chat-project");

/** Live «New Chat» topics of the project, as the SERVER holds them. */
async function serverNewChats(page: Page): Promise<string[]> {
  const res = await page.request.get(`${E2E_BASE}/api/topics`);
  const body = (await res.json()) as { topics?: unknown };
  const list = Array.isArray(body.topics) ? body.topics : Object.values((body.topics ?? body) as object);
  return (list as Array<{ id: string; name: string; projectPath?: string; archived?: boolean }>)
    .filter((t) => t && t.projectPath === PROJECT_PATH && t.name === "New Chat" && !t.archived)
    .map((t) => t.id);
}

test.describe("Nuovo topic · chat nuova DI PROGETTO", () => {
  let hostId = "";
  const hostName = `Project Host ${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-new-chat-project" }));
    hostId = (await createTopic(request, hostName, { projectPath: PROJECT_PATH })).id;
  });

  test.afterAll(async ({ request }) => {
    if (hostId) await deleteTopic(request, hostId);
    removeTmpDir(PROJECT_PATH);
  });

  async function openProject(page: Page) {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
    await page.goto("/");
    const section = page.getByRole("button", { name: /sezione Progetti/ });
    if (await section.count() && (await section.getAttribute("aria-expanded")) === "false") await section.click();
    await projectRow(page, /e2e-new-chat-project/).click();
    const project = page.locator(`[data-testid="project-window"][data-project-path="${PROJECT_PATH}"]`);
    await expect(project).toBeVisible({ timeout: 30_000 });
    // The project's own chat open in its window: the tab to leave the new one for.
    await page.evaluate((topicId) => window.dispatchEvent(new CustomEvent("topics:open-topic", { detail: { topicId, mode: "permanent" } })), hostId);
    await expect(project.getByText(hostName).first()).toBeVisible({ timeout: 15_000 });
    return project;
  }

  test("(e) due clic sul «+» della riga progetto → una sola chat nuova, fuoco nel campo", async ({ page }) => {
    await openProject(page);
    const before = (await serverNewChats(page)).length;
    const row = projectRow(page, /e2e-new-chat-project/);
    for (let i = 0; i < 2; i++) {
      await row.hover();
      await page.locator('[aria-label="Topics sidebar"]').getByTitle("Add to project").first().click();
      await page.getByTestId("pane-add-menu-new-chat").first().click();
      await expect(draftComposer(page)).toBeFocused({ timeout: 10_000 });
    }
    await expect(draftComposer(page)).toHaveCount(1);
    await expect.poll(async () => (await serverNewChats(page)).length, { timeout: 10_000 }).toBe(before + 1);
  });

  test("(f) «New Chat» della tab bar del progetto, poi cambio tab → sparisce, il server non ha un topic in più", async ({ page }) => {
    const project = await openProject(page);
    const before = (await serverNewChats(page)).length;
    await project.getByTestId("pane-add-menu-trigger").first().click();
    await page.getByTestId("pane-add-menu").getByTestId("pane-add-menu-new-chat").click();
    await expect(draftComposer(page)).toBeVisible({ timeout: 10_000 });
    const hostTab = project.getByText(hostName).first();
    await expect(async () => {
      await hostTab.click();
      await expect(draftComposer(page)).toHaveCount(0, { timeout: 1_500 });
    }).toPass({ timeout: 15_000 });
    await expect.poll(async () => (await serverNewChats(page)).length, { timeout: 10_000 }).toBe(before);
  });
});
