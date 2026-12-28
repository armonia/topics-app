/**
 * `@` CITES ANYTHING, FROM THE COMPOSER TO THE ENGINE (MENTION-01).
 *
 * A chat, a card and a file are each found by a part of their name, picked with
 * Enter into a label, sent, drawn as a label in the message and opened by a
 * click; what reaches the engine names the thing by its id. A fake CLI writes
 * down what it was handed.
 *
 * @covers MENTION-01
 * @covers MENTION-02
 * @covers MENTION-03
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { installFakeCli } from "./helpers/fake-claude-cli";
import { goToApp } from "./helpers";
import { archiveTopic, createTopic, deleteTask, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane, patchTopic, unarchiveTopic, waitForPaneStoreQuiet } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { projectIdForPath } from "../../shared/board";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const STAMP = Date.now();
const WRITER = `E2E mention writer ${STAMP}`;
const CLEANER = `pulizia dello spazio ${STAMP}`;
const CARD = `Riordino del magazzino ${STAMP}`;
// Names as the database holds them: brackets, a double space, accents.
const BRACKETS = `[claude] Porto al  verde però ${STAMP}`;
const AS_WRITTEN = `(claude) Porto al verde però ${STAMP}`;
const ELSEWHERE_CARD = `[mac] Spazio su disco ${STAMP}`;
const ELSEWHERE_WORDS = `Liberare le cartelle di build ${STAMP}`;

let project = "";
let cliLog = "";
let writerId = "";
let cleanerId = "";
let cardId = "";
let bracketsId = "";
let elsewhereCardId = "";
let removeCli: (() => void) | null = null;

test.beforeAll(async ({ request }) => {
  project = canonicalTmpDir(`e2e-mention-${STAMP}`);
  mkdirSync(join(project, "note"), { recursive: true });
  writeFileSync(join(project, "note", "spazio-libero.md"), "# Spazio libero\n");
  writerId = (await createTopic(request, WRITER, { projectPath: project, provider: "claude-code" })).id;
  cleanerId = (await createTopic(request, CLEANER, { projectPath: project, provider: "claude-code" })).id;
  const made = await request.post(`${E2E_BASE}/api/boards/${projectIdForPath(project)}/tasks`, { data: { text: CARD, status: "backlog" } });
  expect(made.ok()).toBe(true);
  const body = await made.json();
  cardId = (body.task ?? body).id;
  bracketsId = (await createTopic(request, BRACKETS, { projectPath: project, provider: "claude-code" })).id;
  // The board of the cards with no project: another board than this chat's.
  const other = await request.post(`${E2E_BASE}/api/boards/_none/tasks`, { data: { text: ELSEWHERE_CARD, description: ELSEWHERE_WORDS, status: "backlog" } });
  expect(other.status(), await other.text()).toBeLessThan(300);
  const otherBody = await other.json();
  elsewhereCardId = (otherBody.task ?? otherBody).id;
  cliLog = join(project, "cli.ndjson");
  removeCli = installFakeCli(resolve(__dirname, "helpers/fake-claude-record-input.ts"), { FAKE_CLI_LOG: cliLog });
});

test.beforeEach(async ({ request }) => {
  await resetPaneStore(request, []);
  await seedProjectPane(request, project);
  await seedProjectInnerChats(request, project, [writerId]);
  await waitForPaneStoreQuiet(request);
});

test.afterAll(async ({ request }) => {
  removeCli?.();
  await resetPaneStore(request, []);
  await deleteTask(request, projectIdForPath(project), cardId);
  await deleteTask(request, "_none", elsewhereCardId);
  for (const id of [writerId, cleanerId, bracketsId]) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(project);
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const composer = (page: Page, name: string) =>
  page.getByRole("textbox", { name: new RegExp(`(Campo del messaggio per|Message input for) ${escape(name)}$`) });

/** Everything the CLI was handed on stdin, as text. */
const engineRead = (): string =>
  !existsSync(cliLog) ? "" : readFileSync(cliLog, "utf8").split("\n").filter((l) => l.includes('"event":"stdin"'))
    .map((l) => JSON.stringify(JSON.parse((JSON.parse(l) as { line: string }).line))).join("\n");

/** Types `@query`, takes the row with Enter, writes the rest, sends. */
async function citeAndSend(page: Page, query: string, name: string, kind: string, rest: string, written = name) {
  await goToApp(page);
  const field = composer(page, WRITER);
  await field.waitFor({ state: "visible", timeout: 20_000 });
  await field.click();
  await field.pressSequentially(`${rest} @${query}`);
  const row = page.locator(`[data-mention-menu] [data-testid="new-tab-row"][data-kind="${kind}"]`).filter({ hasText: name });
  await expect(row, "the menu offers the thing by a part of its name").toBeVisible({ timeout: 10_000 });
  await expect(row).toHaveAttribute("aria-selected", "true");
  await field.press("Enter");
  await expect(field, "Enter picks it, and does not send").toHaveValue(`${rest} @${written} `);
  const area = page.getByTestId("chat-input-area").first();
  await expect(area.getByTestId("mention-chip"), "a label in the composer").toContainText(name);
  await field.press("Enter");
  await expect(field).toHaveValue("");
  const chip = page.getByTestId("chat-message").filter({ hasText: rest }).getByTestId("mention-chip");
  await expect(chip, "a label in the sent message").toContainText(name);
  return chip;
}

test("a chat is found by part of its name, sent as a label with its id, and opened by a click", async ({ page }, testInfo) => {
  testInfo.annotations.push({ type: "spec", description: "MENTION-01" });
  const chip = await citeAndSend(page, "pulizia dello", CLEANER, "chat", `dello spazio se ne occupa ${STAMP}`);
  await expect.poll(engineRead, { timeout: 15_000, message: "the engine is told the id and how to use it" })
    .toContain(`(topic_id: ${cleanerId}): read it with read_chat_messages`);
  await chip.getByRole("button").click();
  await expect(composer(page, CLEANER), "the click opens that chat").toBeVisible({ timeout: 10_000 });
});

test("a card is cited the same way, and its label opens it", async ({ page }, testInfo) => {
  testInfo.annotations.push({ type: "spec", description: "MENTION-02" });
  const chip = await citeAndSend(page, "riordino magaz", CARD, "task", `guarda la card ${STAMP}`);
  await expect.poll(engineRead, { timeout: 15_000 }).toContain(`(task_id: ${cardId}): read it with get_task`);
  await chip.getByRole("button").click();
  await expect(page.getByTestId("task-detail-drawer")).toBeVisible({ timeout: 10_000 });
});

test("a name with brackets and double spaces is sent as a label, not as words", async ({ page }, testInfo) => {
  testInfo.annotations.push({ type: "spec", description: "MENTION-02" });
  await citeAndSend(page, "porto al verde", "Porto al", "chat", `le quadre ${STAMP}`, AS_WRITTEN);
  await expect.poll(engineRead, { timeout: 15_000 }).toContain(`(topic_id: ${bracketsId})`);
});

test("a card of another project reaches the engine with its title, status and description", async ({ page }, testInfo) => {
  testInfo.annotations.push({ type: "spec", description: "MENTION-02" });
  await citeAndSend(page, "spazio su disco", "Spazio su disco", "task", `quella di là ${STAMP}`, `(mac) Spazio su disco ${STAMP}`);
  await expect.poll(engineRead, { timeout: 15_000 }).toContain(`(task_id: ${elsewhereCardId}): it is on another project's board`);
  expect(engineRead()).toContain("Its status is backlog.");
  expect(engineRead()).toContain(ELSEWHERE_WORDS);
});

test("a file is cited the same way, and its label opens it", async ({ page }, testInfo) => {
  testInfo.annotations.push({ type: "spec", description: "MENTION-02" });
  const chip = await citeAndSend(page, "spazio-lib", "spazio-libero.md", "file", `leggi il file ${STAMP}`);
  await expect.poll(engineRead, { timeout: 15_000 }).toContain(`(path: ${project}/note/spazio-libero.md)`);
  await chip.getByRole("button").click();
  await expect(page.getByTestId("file-pane").first()).toBeVisible({ timeout: 10_000 });
});

test("a label follows a rename, and says when the chat is archived", async ({ page, request }, testInfo) => {
  testInfo.annotations.push({ type: "spec", description: "MENTION-02" });
  const chip = await citeAndSend(page, "pulizia dello", CLEANER, "chat", `il nome nuovo ${STAMP}`);
  await patchTopic(request, cleanerId, { name: `magazzino ordinato ${STAMP}` });
  await expect(chip).toContainText(`magazzino ordinato ${STAMP}`);
  await archiveTopic(request, cleanerId);
  await expect(chip).toContainText("Archiviata");
  await unarchiveTopic(request, cleanerId);
  await patchTopic(request, cleanerId, { name: CLEANER });
});

test("an archived card says so on its label", async ({ page, request }, testInfo) => {
  testInfo.annotations.push({ type: "spec", description: "MENTION-02" });
  const chip = await citeAndSend(page, "riordino magaz", CARD, "task", `la card chiusa ${STAMP}`);
  const archived = await request.delete(`${E2E_BASE}/api/boards/${projectIdForPath(project)}/tasks/${cardId}`);
  expect(archived.ok()).toBe(true);
  await expect(chip).toContainText("Archiviata", { timeout: 10_000 });
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 812 } });

  test("the menu stands above the keyboard, a finger tall per row", async ({ page }, testInfo) => {
    testInfo.annotations.push({ type: "spec", description: "MENTION-03" });
    await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
    await page.goto(`${E2E_BASE}/topic/${writerId}`);
    const field = page.getByTestId("chat-message-input").first();
    await expect(field).toBeVisible({ timeout: 20_000 });
    await field.tap();
    // The keyboard of an iPhone 17: the visual viewport shortens, the page does not.
    await page.evaluate(() => {
      const vv = window.visualViewport!;
      Object.defineProperty(vv, "height", { configurable: true, value: 409 });
      vv.dispatchEvent(new Event("resize"));
    });
    await field.pressSequentially("@pulizia");
    const menu = page.locator("[data-mention-menu]");
    await expect(menu.getByTestId("new-tab-row").first()).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => {
      const [box, input] = [(await menu.boundingBox())!, (await field.boundingBox())!];
      return box.y >= 0 && box.y + box.height <= input.y && input.y + input.height <= 409;
    }, { message: "whole on screen, above the field, which is above the keyboard" }).toBe(true);
    for (const row of await menu.getByTestId("new-tab-row").all()) {
      expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await menu.getByTestId("new-tab-row").filter({ hasText: CLEANER }).tap();
    await expect(field).toHaveValue(`@${CLEANER} `);
  });
});
