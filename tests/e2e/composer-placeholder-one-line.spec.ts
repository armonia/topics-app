/**
 * AN EMPTY FIELD IS ONE LINE, WHATEVER STANDS BESIDE IT (CHAT-FIELD-02).
 *
 * On a phone the model of a chat that is not on the usual one took 80px of the
 * row, and the one word of the placeholder broke in two: an empty field two
 * lines tall. The model gives up its room first and its name still reads; where
 * even that is not enough the words are cut short, on their one line.
 *
 * @covers CHAT-FIELD-02
 */
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import EN from "../../client/src/lib/i18n-chat-en";
import IT from "../../client/src/lib/i18n-chat-it";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";

hermetic(test);
test.use({ hasTouch: true });
const WORDS = { it: IT, en: EN } as const;
type Language = keyof typeof WORDS;
const PROJECT = canonicalTmpDir("e2e-one-line");
let alone = "";
let inProject = "";
let fake: FakeAnthropic | null = null;
let undoFake: (() => void) | null = null;
const native = (data: { on: boolean; workspace?: string }) => fetch(`${E2E_BASE}/api/test/native-runtime`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });

test.beforeAll(async ({ request }) => {
  // The widest thing the row can say of a model: its name, and that it goes through Topics.
  fake = await startFakeAnthropic({});
  undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
  expect((await native({ on: true, workspace: PROJECT })).ok).toBe(true);
  alone = (await createTopic(request, `Una riga ${Date.now()}`)).id;
  inProject = (await createTopic(request, `Una riga nel progetto ${Date.now()}`, { projectPath: PROJECT })).id;
  for (const id of [alone, inProject]) {
    const sessionKey = `topic:${id.slice(0, 8)}`;
    const asked = await seedMessage(request, { sessionKey, role: "user", content: "Quanto manca?" });
    await seedMessage(request, { sessionKey, role: "assistant", content: "Domani alle 9.", parentId: asked.id });
    await patchTopic(request, id, { provider: "topics" });
  }
});
test.afterAll(async ({ request }) => {
  for (const id of [alone, inProject]) if (id) await deleteTopic(request, id);
  await native({ on: false }).catch(() => {});
  undoFake?.();
  await fake?.close();
  removeTmpDir(PROJECT);
});

async function openChat(page: Page, id: string, language: Language, width: number, settings: Record<string, unknown> = {}): Promise<Locator> {
  await resetPaneStore(page.request, [id]);
  await page.addInitScript((saved) => {
    try {
      localStorage.setItem("topics-mobile-drawer-collapsed", "1");
      localStorage.setItem("app-settings", saved);
    } catch { /* about:blank has none */ }
  }, JSON.stringify({ language, tabsPosition: "side", ...settings }));
  await page.setViewportSize({ width, height: 844 });
  await page.goto(`/?topic=${id}`);
  const field = page.getByTestId("chat-message-input");
  await expect(field).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("composer-row").getByTestId("session-profile-pill-label"), "the model is in the row").toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("composer-row").getByTestId("model-route-mark"), "a chat that goes through Topics").toHaveCount(1);
  return field;
}

/** The empty field and the model beside it, as drawn: lines of the field, the width its words ask and have, and what is left of the model's name. */
const measure = (field: Locator) => field.evaluate((el) => {
  const area = el as HTMLTextAreaElement;
  const ctx = document.createElement("canvas").getContext("2d")!;
  const wide = (text: string, of: Element) => { const s = getComputedStyle(of); ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`; return Math.ceil(ctx.measureText(text).width); };
  const s = getComputedStyle(area);
  const inner = (px: string, py: string) => parseFloat(px) + parseFloat(py);
  const row = area.closest('[data-testid="composer-row"]')!;
  const pill = row.querySelector<HTMLElement>('[data-testid="session-profile-pill"]')!;
  const name = pill.querySelector<HTMLElement>('[data-testid="session-profile-pill-label"]')!;
  const full = name.textContent!.trim();
  return {
    value: area.value, says: area.placeholder,
    lines: (area.clientHeight - inner(s.paddingTop, s.paddingBottom)) / parseFloat(s.lineHeight),
    height: area.offsetHeight, buttons: row.querySelector<HTMLElement>('[data-testid="composer-add-menu"]')!.offsetHeight,
    asks: wide(area.placeholder, area), room: Math.floor(area.clientWidth - inner(s.paddingLeft, s.paddingRight)),
    model: full, pill: Math.round(pill.getBoundingClientRect().width), name: name.clientWidth,
    firstWord: Math.min(wide(full, name), wide(`${full.split(" ")[0]!.slice(0, 5)}…`, name)),
    past: row.scrollWidth - row.clientWidth,
  };
});

async function expectOneLine(page: Page, field: Locator, words: string, what: string) {
  await expect(field).toHaveAttribute("placeholder", words);
  const m = await measure(field);
  console.log(`one-line ${test.info().project.name} ${what} ${JSON.stringify(m)}`);
  const dir = process.env.WORK_SHOT_DIR;
  if (dir) await page.screenshot({ path: join(dir, `one-line-${what.replaceAll(" ", "-")}-${test.info().project.name}.png`) });
  expect(m.value, "the field is empty").toBe("");
  expect(m.lines, `${what}: lines of an empty field`).toBeCloseTo(1, 1);
  expect(m.height, `${what}: as tall as the buttons beside it`).toBe(m.buttons);
  expect(m.name, `${what}: the model's name still reads`).toBeGreaterThanOrEqual(m.firstWord);
  expect(m.past, `${what}: nothing past the edge of the row`).toBeLessThanOrEqual(0);
  return m;
}

for (const language of ["it", "en"] as const) {
  const words = WORDS[language] as Record<string, string>;
  for (const width of [390, 360]) {
    test(`message and reply on one line at ${width}, in ${language}`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-02" });
      const field = await openChat(page, alone, language, width);
      const message = await expectOneLine(page, field, words["chat.composer.placeholder"]!, `message ${width} ${language}`);
      if (width === 390) expect(message.room, "whole, not only on one line").toBeGreaterThanOrEqual(message.asks);
      await page.getByRole("button", { name: words["chat.message.reply"]!, exact: true }).last().dispatchEvent("click");
      const reply = await expectOneLine(page, field, words["chat.composer.placeholderReply"]!, `reply ${width} ${language}`);
      if (width === 390) expect(reply.room, "whole, not only on one line").toBeGreaterThanOrEqual(reply.asks);
    });
  }

  test(`a project's longer words on one line in a card as narrow, in ${language}`, async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-02" });
    // Beside the column at its widest a tablet leaves the chat a phone's width, and there the words are the project's.
    const field = await openChat(page, inProject, language, 800, { sidebarWidth: 400, sidebarCollapsed: false });
    const reopen = page.getByTestId("sidebar-reopen").filter({ visible: true });
    if ((await reopen.count()) > 0) await reopen.first().click();
    await expect.poll(() => page.getByTestId("composer-row").evaluate((el) => el.clientWidth), { message: "the card is narrow" }).toBeLessThan(420);
    await expectOneLine(page, field, words["chat.composer.placeholderProject"]!, `project 800 ${language}`);
  });
}
