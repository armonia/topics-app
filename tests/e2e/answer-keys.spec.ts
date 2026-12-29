/**
 * Every dialog and every question answers from the keyboard with one rule
 * (`client/src/lib/answerKeys.ts`): what can be undone takes Enter, what cannot
 * takes Cmd+Enter, and the chat field lends its keys only while it is empty.
 *
 * @covers DIALOG-02
 * @covers ASK-16
 */
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { seedMessage } from "./helpers/seed-messages";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const MOD_ENTER = "ControlOrMeta+Enter";
/** Past the reflex guard (400 ms), on the page's own clock. */
const settle = (page: Page) => page.clock.fastForward(500);

/** An Enter the keyboard cannot send on demand: held down, inside a composition. */
const rawEnter = (page: Page, init: { repeat?: boolean; isComposing?: boolean }) => page.evaluate((extra) => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...extra }));
}, init);

test.describe("Keys that answer", () => {
  let topicId: string;
  let topicName: string;
  let sessionKey: string;
  let call = 0;

  test.beforeEach(async ({ page, request }) => {
    await page.clock.install();
    topicName = `keys-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    sessionKey = full.sessionKey ?? full.topic?.sessionKey;
    await resetPaneStore(request, [topicId]);
  });
  test.afterEach(async ({ request }) => { await deleteTopic(request, topicId); });

  async function openChat(page: Page, chatPage: { messageInput: Locator }) {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
  }

  /**
   * Every message the chat sends, answered with an empty turn. The stub stands in
   * for the server, which closes the open question a stored message answers.
   */
  async function sentMessages(page: Page, request: APIRequestContext) {
    const sent: string[] = [];
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postData() ?? "";
      sent.push(body);
      const answered = /Answer to open question ([0-9a-f]{8})/.exec(body)?.[1];
      if (answered) expect((await request.delete(`${questionsUrl()}/${answered}`)).ok()).toBe(true);
      return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" });
    });
    return sent;
  }

  const questionsUrl = () => `/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`;
  const pose = async (request: APIRequestContext, question: string, options: { label: string; recommended?: boolean }[], askClass = "decision") => {
    const res = await request.post(questionsUrl(), { data: { class: askClass, question, options } });
    expect(res.status()).toBe(201);
  };

  const FORMATS = [{ class: "decision", question: "Which formats?", header: "Formats", multiSelect: true, options: [{ label: "PDF" }, { label: "CSV" }, { label: "HTML" }] }];
  /** An ask that stops the agent. */
  async function seedAsk(request: APIRequestContext) {
    const id = `keys-ask-${call++}`;
    await seedMessage(request, { sessionKey, role: "user", content: "help me decide" });
    await seedMessage(request, {
      sessionKey, role: "assistant", content: "I need a choice:",
      toolCalls: [{ id, name: "mcp__topics__ask_user_question", args: { questions: FORMATS }, status: "waiting_for_input", startedAt: Date.now() - 4_000, userInputSchema: { kind: "questions", questions: FORMATS } }],
    });
    return id;
  }

  async function seedPermission(request: APIRequestContext) {
    const id = `keys-permission-${call++}`;
    const input = { flyFrom: "NAP", flyTo: "RAK" };
    const toolCall = {
      id, name: "mcp__gateway__search-flight", args: input, status: "awaiting_permission" as const, startedAt: Date.now() - 3_000,
      permissionRequest: { toolName: "mcp__gateway__search-flight", input, requestedAt: Date.now() - 3_000 },
    };
    await seedMessage(request, { sessionKey, role: "user", content: "find a flight" });
    await seedMessage(request, { sessionKey, role: "assistant", content: "Looking:", toolCalls: [toolCall], blocks: [{ kind: "text", text: "Looking:" }, { kind: "tool", toolCall }] });
    return id;
  }

  const row = (page: Page) => page.getByRole("treeitem", { name: new RegExp(topicName) });
  const archiveDialog = (page: Page) => page.getByRole("dialog", { name: "Archiviare il topic?" });
  async function askArchive(page: Page) {
    await row(page).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Archivia", exact: true }).click();
    await expect(archiveDialog(page)).toBeVisible();
  }
  const clearDialog = (page: Page) => page.getByRole("dialog", { name: "Svuoto la conversazione?" });
  async function askClear(page: Page) {
    await page.getByRole("button", { name: "Strumenti e comandi" }).click();
    await page.getByTestId("composer-open-commands").click();
    await page.getByTestId("slash-menu").locator('[data-cmd="/clear"]').click();
    await expect(clearDialog(page)).toBeVisible();
  }

  test("a confirmation that can be undone: Esc cancels, Enter confirms, a reflex does neither", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "DIALOG-02" });
    await openChat(page, chatPage);
    // The early Enter: sent in the very frame that draws the dialog.
    await page.evaluate(() => {
      const seen = new MutationObserver(() => {
        if (!document.querySelector('[role="dialog"] [data-main-answer]')) return;
        seen.disconnect();
        (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        document.documentElement.dataset.earlyEnter = "sent";
      });
      seen.observe(document.body, { childList: true, subtree: true });
    });
    await askArchive(page);
    await expect(page.locator("html")).toHaveAttribute("data-early-enter", "sent");
    await settle(page);
    await expect(archiveDialog(page), "too early").toBeVisible();
    await rawEnter(page, { repeat: true });
    await expect(archiveDialog(page), "held down").toBeVisible();
    await rawEnter(page, { isComposing: true });
    await expect(archiveDialog(page), "composing").toBeVisible();
    await page.keyboard.press("Escape");
    await expect(archiveDialog(page)).toHaveCount(0);
    await expect(row(page)).toBeVisible();

    // Tab reaches Cancel, and there Enter is Cancel's.
    await askArchive(page);
    await settle(page);
    const cancel = archiveDialog(page).getByRole("button", { name: "Annulla", exact: true });
    for (let i = 0; i < 4 && !(await cancel.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(archiveDialog(page)).toHaveCount(0);
    await expect(row(page)).toBeVisible();

    await askArchive(page);
    await settle(page);
    const archived = page.waitForRequest((r) => r.url().includes(topicId) && r.method() !== "GET");
    await page.keyboard.press("Enter");
    await archived;
    await expect(archiveDialog(page)).toHaveCount(0);
  });

  test("a confirmation that cannot be undone: Enter does nothing, Cmd+Enter confirms", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "DIALOG-02" });
    await openChat(page, chatPage);
    await askClear(page);
    await settle(page);
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(clearDialog(page)).toBeVisible();
    await page.keyboard.press(MOD_ENTER);
    await expect(clearDialog(page)).toHaveCount(0);
    await expect(page.getByText("Conversazione svuotata")).toBeVisible({ timeout: 10_000 });
  });

  test("two dialogs, one over the other: only the top one answers", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "DIALOG-02" });
    await openChat(page, chatPage);
    const form = page.getByRole("dialog", { name: "Nuova chat" });
    const unsaved = page.getByRole("dialog", { name: "Ci sono modifiche non salvate." });
    await page.keyboard.press("Meta+Shift+n");
    await form.locator("textarea").fill("Compare the three offers");
    await page.keyboard.press("Enter");
    await expect(form.locator("textarea"), "many lines: Enter breaks the line").toHaveValue("Compare the three offers\n");
    await page.keyboard.press("Escape");
    await expect(unsaved).toBeVisible();
    await settle(page);
    // Enter reaches neither: the top one throws words away, the one below would create a chat.
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(unsaved).toBeVisible();
    await expect(form).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(unsaved).toHaveCount(0);
    await expect(form.locator("textarea")).toHaveValue("Compare the three offers\n");
    await page.keyboard.press("Escape");
    await expect(unsaved).toBeVisible();
    await settle(page);
    await page.keyboard.press(MOD_ENTER);
    await expect(form).toHaveCount(0);
  });

  test("the chat field wins while it holds words, and lends its keys when empty", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "ASK-16" });
    const sent = await sentMessages(page, request);
    await pose(request, "Which region?", [{ label: "Paris" }, { label: "Milan", recommended: true }, { label: "Dublin" }]);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question");
    const option = (at: number) => question.getByTestId("open-question-option").nth(at);
    await expect(question).toBeVisible({ timeout: 10_000 });
    await settle(page);

    // Full: the arrows and Enter are the message's.
    await chatPage.messageInput.fill("just a note");
    await page.keyboard.press("ArrowDown");
    await expect(chatPage.messageInput).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toContain("just a note");
    expect(sent[0]).not.toContain("Answer to open question");
    await expect(question).toBeVisible();

    // Empty: a number is a character, ArrowDown goes in on the recommended one, which stands first (Milan, Paris, Dublin).
    await expect(chatPage.messageInput).toHaveValue("");
    await chatPage.messageInput.focus();
    await page.keyboard.press("2");
    await expect(chatPage.messageInput).toHaveValue("2");
    await page.keyboard.press("Backspace");
    // Words were just in the field: the keys stay the message's until the reflex guard is past.
    await settle(page);
    await page.keyboard.press("ArrowDown");
    await expect(option(0)).toBeFocused();
    await expect(option(0)).toContainText("Milan");
    await page.keyboard.press("ArrowDown");
    await expect(option(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(question).toHaveCount(0, { timeout: 10_000 });
    expect(sent.at(-1)).toContain("Paris");
  });

  test("nobody recommends: Enter in the empty chat field answers nothing, a number on the question does", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "ASK-16" });
    const sent = await sentMessages(page, request);
    await pose(request, "Which region?", [{ label: "Paris" }, { label: "Milan" }]);
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question");
    await expect(question).toBeVisible({ timeout: 10_000 });
    await settle(page);
    await chatPage.messageInput.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    expect(sent).toEqual([]);
    await question.getByTestId("open-question-option").first().focus();
    await page.keyboard.press("2");
    await expect(question).toHaveCount(0, { timeout: 10_000 });
    expect(sent, "the first Enter sent nothing").toHaveLength(1);
    expect(sent[0]).toContain("Milan");
  });

  test("a question about money takes Cmd+Enter", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "ASK-16" });
    const sent = await sentMessages(page, request);
    await pose(request, "Buy the yearly plan?", [{ label: "Buy", recommended: true }, { label: "Wait" }], "money");
    await openChat(page, chatPage);
    const question = page.getByTestId("open-question");
    await expect(question).toBeVisible({ timeout: 10_000 });
    await settle(page);
    await chatPage.messageInput.focus();
    await page.keyboard.press("Enter");
    await question.getByTestId("open-question-option").first().focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await page.keyboard.press("1");
    await settle(page);
    expect(sent).toEqual([]);
    await page.keyboard.press(MOD_ENTER);
    await expect(question).toHaveCount(0, { timeout: 10_000 });
    expect(sent, "only Cmd+Enter answered").toHaveLength(1);
    expect(sent[0]).toContain("Buy");
  });

  test("multiple choice: Space marks, Enter does nothing, Cmd+Enter sends", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "ASK-16" });
    const id = await seedAsk(request);
    await openChat(page, chatPage);
    const form = page.getByTestId(`tool-input-form-${id}`);
    await expect(form).toBeVisible({ timeout: 15_000 });
    await settle(page);
    const box = (label: string) => form.locator(`input[type="checkbox"][value="${label}"]`);
    const answers: string[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && (r.postData() ?? "").includes("Which formats?")) answers.push(r.postData()!); });
    await box("PDF").focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowDown");
    await expect(box("CSV")).toBeFocused();
    await expect(box("CSV"), "an arrow marks nothing").not.toBeChecked();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Space");
    await page.keyboard.press("Enter");
    await settle(page);
    expect(answers).toEqual([]);
    await expect(box("PDF")).toBeChecked();
    await expect(box("HTML")).toBeChecked();
    await page.keyboard.press(MOD_ENTER);
    await expect.poll(() => answers.length).toBe(1);
    expect(answers[0]).toContain("PDF");
    expect(answers[0]).toContain("HTML");
    expect(answers[0]).not.toContain("CSV");
  });

  test("a permission: Enter never grants it, Cmd+Enter does", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "ASK-16" });
    const id = await seedPermission(request);
    const decisions: string[] = [];
    await page.route("**/permission-response", (route) => {
      decisions.push(route.request().postData() ?? "");
      return route.fulfill({ status: 200, json: { ok: true } });
    });
    await openChat(page, chatPage);
    await expect(page.getByTestId(`tool-permission-${id}`)).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await page.getByTestId(`tool-permission-allow-${id}`).focus();
    await page.keyboard.press("Enter");
    await settle(page);
    expect(decisions).toEqual([]);
    await page.keyboard.press(MOD_ENTER);
    await expect.poll(() => decisions.length).toBe(1);
    expect(decisions[0]).toContain('"allow"');
  });

  for (const [width, height] of [[390, 844], [834, 1112], [1440, 900]] as const) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`the keys are written inside the buttons: ${width} ${colorScheme}`, async ({ page, request, chatPage }) => {
        test.info().annotations.push({ type: "spec", description: "DIALOG-02" });
        test.setTimeout(90_000);
        const shot = async (name: string) => {
          expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
          await page.screenshot({ path: `test-results/answer-keys-${name}-${width}-${colorScheme}.png`, animations: "disabled" });
        };
        // Opened wide, then narrowed: the way in is not what is under test.
        const wide = () => page.setViewportSize({ width: 1440, height: 900 });
        const small = () => page.setViewportSize({ width, height });
        await wide();
        await page.emulateMedia({ colorScheme });
        await openChat(page, chatPage);

        await askArchive(page);
        await small();
        await expect(archiveDialog(page).locator("[data-main-answer]")).toHaveAttribute("aria-keyshortcuts", /^Enter /);
        await shot("reversible");
        await page.keyboard.press("Escape");
        await wide();

        await askClear(page);
        await small();
        await expect(clearDialog(page).locator("[data-main-answer]")).toHaveAttribute("aria-keyshortcuts", /^(Meta|Control)\+Enter$/);
        await shot("irreversible");
        await page.keyboard.press("Escape");

        await pose(request, "Which region?", [{ label: "Paris" }, { label: "Milan", recommended: true }, { label: "Dublin" }]);
        const options = page.getByTestId("open-question-option");
        await expect(options).toHaveCount(3, { timeout: 10_000 });
        // The sign moves with the highlight, and no option changes width.
        const widths = () => options.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
        const before = await widths();
        await shot("recommended");
        await options.first().focus();
        expect(await widths()).toEqual(before);
        const left = await (await request.get(questionsUrl())).json();
        for (const q of left.questions ?? []) await request.delete(`${questionsUrl()}/${q.id}`);

        const permission = await seedPermission(request);
        await page.reload();
        await expect(page.getByTestId(`tool-permission-${permission}`)).toBeVisible({ timeout: 15_000 });
        await page.getByTestId(`tool-permission-${permission}`).scrollIntoViewIfNeeded();
        await shot("permission");

        const ask = await seedAsk(request);
        await page.reload();
        await expect(page.getByTestId(`tool-input-form-${ask}`)).toBeVisible({ timeout: 15_000 });
        await shot("multiple");
      });
    }
  }
});
