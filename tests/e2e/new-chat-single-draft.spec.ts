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
 *       a new one.
 *
 * Follow-up (the rule holds everywhere, projects included, touched or not):
 *   (e) project: two clicks on the project row's «+» → ONE new chat, with focus;
 *   (f) project: «New Chat» of the project's tab bar, then another tab → the
 *       empty one is gone and the server has no extra live topic;
 *   (g) no project: new chat, a click in the field (nothing typed), another
 *       tab → gone;
 *   (h) new chat with text typed but not sent, another tab → it stays;
 *   (i) project: a double click during the creation round trip → ONE topic.
 *
 * @covers LAYOUT-02
 * @covers CHAT-NEWEMPTY-01
 */
import { expect, test, type Page } from "@playwright/test";
import { goToApp, ensureTopicVisible } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpRoot } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { join } from "path";
import { chooseInTabSheet } from "./helpers/tab-sheet";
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

  test("(shots) scatti della chat nuova a 1440 e a 390", async ({ page }, testInfo) => {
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

  /** The click-in-the-field + switch-tab loop shared by (g) and (h). */
  async function leaveDraft(page: Page, hostTab: ReturnType<Page["locator"]>) {
    await expect(async () => {
      if ((await draftTabs(page).count()) > 0) await draftTabs(page).first().click();
      await hostTab.click();
      await expect(draftTabs(page)).toHaveCount(0, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
  }

  test("(g) senza progetto: un clic nel campo senza scrivere non la rende permanente", async ({ page }) => {
    const hostTab = await openHost(page);
    await newChatAppearsFocused(page);
    await draftComposer(page).click();
    await leaveDraft(page, hostTab);
    await expect(draftComposer(page)).toHaveCount(0);
  });

  test("(h) con del testo scritto e non inviato, cambiando tab la chat resta", async ({ page }) => {
    const hostTab = await openHost(page);
    await newChatAppearsFocused(page);
    await page.keyboard.type("bozza da non perdere");
    await hostTab.click();
    // Wait out the deferred close (DRAFT_CLOSE_DELAY_MS) in the page's own clock.
    await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 1_500)));
    await expect(draftTabs(page)).toHaveCount(1);
    await draftTabs(page).first().click();
    await expect(draftComposer(page)).toHaveValue("bozza da non perdere");
  });
});

/** A project with one chat, so its window and its sidebar row exist. */
test.describe("Nuovo topic · una sola chat vuota nei progetti", () => {
  const PROJECT_DIR = join(canonicalTmpRoot(), `e2e-new-chat-project-${Date.now()}`);
  let hostId = "";
  const hostName = `Project Host ${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    hostId = (await createTopic(request, hostName, { projectPath: PROJECT_DIR })).id;
  });

  test.afterAll(async ({ request }) => {
    for (const t of await liveNewChats(request)) await deleteTopic(request, t);
    if (hostId) await deleteTopic(request, hostId);
  });

  test.beforeEach(async ({ request }) => {
    // Each case starts with no «New Chat» of this project left by the previous one.
    for (const t of await liveNewChats(request)) await deleteTopic(request, t);
    await resetPaneStore(request, []);
    await seedProjectPane(request, PROJECT_DIR);
    await seedProjectInnerChats(request, PROJECT_DIR, [hostId]);
  });

  /** Live «New Chat» topics of the project, as the server holds them. */
  async function liveNewChats(request: import("@playwright/test").APIRequestContext): Promise<string[]> {
    const res = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
    type Row = { id: string; name: string; projectPath?: string | null; archived?: boolean };
    const body = (await res.json()) as { topics?: Row[] | Record<string, Row> } | Row[] | Record<string, Row>;
    const raw = Array.isArray(body) ? body : (body as { topics?: Row[] | Record<string, Row> }).topics ?? body;
    const list: Row[] = Array.isArray(raw) ? raw : Object.values(raw as Record<string, Row>);
    return list.filter((t) => t.name === "New Chat" && !t.archived && (t.projectPath ?? "").includes("e2e-new-chat-project")).map((t) => t.id);
  }

  const projectRowPlus = (page: Page) =>
    page.locator('[data-testid="pane-add-menu-trigger"][title="Add to project"], [data-testid="pane-add-menu-trigger"][title="Aggiungi al progetto"]').first();

  async function clickProjectRowNewChat(page: Page) {
    // The «+» is revealed by hovering the project's row.
    await page.getByText(/e2e-new-chat-project-/).first().hover();
    await projectRowPlus(page).click();
    await page.getByTestId("pane-add-menu-new-chat").first().click();
  }

  async function openProject(page: Page) {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await expect(page.getByText(new RegExp(hostName)).first()).toBeVisible({ timeout: 15_000 });
  }

  const projectComposer = (page: Page) =>
    page.getByRole("textbox", { name: /Campo del messaggio per New Chat/ });

  test("(e) due clic sul «+» della riga progetto: una sola chat nuova, col fuoco nel campo", async ({ page, request }) => {
    await openProject(page);
    await clickProjectRowNewChat(page);
    await expect(projectComposer(page)).toBeVisible({ timeout: 10_000 });
    await expect(projectComposer(page)).toBeFocused({ timeout: 5_000 });
    await clickProjectRowNewChat(page);
    await expect(projectComposer(page)).toHaveCount(1);
    await expect(projectComposer(page)).toBeFocused({ timeout: 5_000 });
    expect(await liveNewChats(request)).toHaveLength(1);
  });

  test("(f) «New Chat» della tab bar del progetto, poi un'altra tab: la vuota sparisce e il server non ha un topic in più", async ({ page, request }) => {
    await openProject(page);
    const hostTab = page.getByText(new RegExp(hostName)).first();
    await hostTab.click();
    await page.getByTestId("project-window").getByTestId("pane-add-menu-trigger").first().click();
    await page.getByTestId("pane-add-menu-new-chat").first().click();
    await expect(projectComposer(page)).toBeVisible({ timeout: 10_000 });
    // Looked at for longer than DRAFT_MIN_LOOKED_AT_MS (the bounce guard), in
    // the page's own clock: only then is leaving it a real «left it empty».
    await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 800)));
    await hostTab.click();
    await expect(projectComposer(page)).toHaveCount(0, { timeout: 5_000 });
    await expect.poll(async () => (await liveNewChats(request)).length, { timeout: 10_000 }).toBe(0);
  });

  test("(j) split di una pane sola, compagna lasciata vuota: cambio tab, il server ha un topic vuoto in meno", async ({ page, request }) => {
    // The project window holds NO other chat: the new chat is a lone pane.
    await seedProjectInnerChats(request, PROJECT_DIR, []);
    const otherName = `Other Chat ${Date.now()}`;
    const otherId = (await createTopic(request, otherName)).id;
    await goToApp(page);
    await page.keyboard.press("Escape");
    await clickProjectRowNewChat(page);
    await expect(projectComposer(page)).toBeVisible({ timeout: 10_000 });
    const otherTab = page.getByText(otherName).first();
    const projectWindow = page.getByTestId("project-window");
    const cells = projectWindow.locator("[data-split-surface] [data-split-leaf]");
    const tabs = projectWindow.locator('[data-testid="panel-tab-bar"] [draggable="true"]');
    await chooseInTabSheet(page, tabs.last(), "Dividi a destra");
    await expect.poll(() => cells.count(), { timeout: 15_000 }).toBe(2);
    await expect.poll(async () => (await liveNewChats(request)).length, { timeout: 10_000 }).toBe(2);
    // Split on screen for longer than the bounce guard: the companion must survive it.
    await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 1500)));
    expect((await liveNewChats(request)).length).toBe(2);
    await otherTab.click();
    await expect.poll(async () => (await liveNewChats(request)).length, { timeout: 10_000 }).toBeLessThan(2);
    await deleteTopic(request, otherId);
  });

  test("(j2) probe: after leaving the split both empty chats are archived", async ({ page, request }) => {
    // The project window holds NO other chat: the new chat is a lone pane.
    await seedProjectInnerChats(request, PROJECT_DIR, []);
    const otherName = `Other Chat ${Date.now()}`;
    const otherId = (await createTopic(request, otherName)).id;
    await goToApp(page);
    await page.keyboard.press("Escape");
    await clickProjectRowNewChat(page);
    await expect(projectComposer(page)).toBeVisible({ timeout: 10_000 });
    const otherTab = page.getByText(otherName).first();
    const projectWindow = page.getByTestId("project-window");
    const cells = projectWindow.locator("[data-split-surface] [data-split-leaf]");
    const tabs = projectWindow.locator('[data-testid="panel-tab-bar"] [draggable="true"]');
    await chooseInTabSheet(page, tabs.last(), "Dividi a destra");
    await expect.poll(() => cells.count(), { timeout: 15_000 }).toBe(2);
    await expect.poll(async () => (await liveNewChats(request)).length, { timeout: 10_000 }).toBe(2);
    // Split on screen for longer than the bounce guard: the companion must survive it.
    await page.evaluate(() => new Promise<void>((r) => setTimeout(r, 1500)));
    expect((await liveNewChats(request)).length).toBe(2);
    await otherTab.click();
    await expect.poll(async () => (await liveNewChats(request)).length, { timeout: 10_000 }).toBe(0);
    await deleteTopic(request, otherId);
  });

  test("(i) un secondo clic mentre la creazione è in volo non crea un secondo topic", async ({ page, request }) => {
    await openProject(page);
    // Hold the creation request open so the second click lands during the round trip.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    await page.route("**/api/topics", async (route) => {
      if (route.request().method() === "POST") await gate;
      await route.continue();
    });
    await clickProjectRowNewChat(page);
    await clickProjectRowNewChat(page);
    release();
    await expect(projectComposer(page)).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => (await liveNewChats(request)).length, { timeout: 10_000 }).toBe(1);
  });
});
