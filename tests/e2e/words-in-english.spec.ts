/**
 * THE WORDS THAT LEFT THE START, READ IN ENGLISH (I18N-01). They travel now with
 * the pieces that say them: one that says a word without bringing it prints its
 * bare key, and one that brings Italian alone prints Italian in an English app.
 * Both only on screen, and only where that piece opens first. So the column, the
 * foot of a chat, its work, the slash commands, the «+» and the bell are opened
 * in English, and every string on screen is read: no key, and no Italian of
 * those words.
 *
 * @covers I18N-01
 */
import { expect, test, type Page } from "@playwright/test";
import EN from "../../client/src/lib/i18n-en";
import IT from "../../client/src/lib/i18n-it";
import BELL_IT from "../../client/src/lib/i18n-bell-it";
import SLASH_EN from "../../client/src/lib/i18n-chat-slash-en";
import SLASH_IT from "../../client/src/lib/i18n-chat-slash-it";
import WORK_EN from "../../client/src/lib/i18n-chat-work-en";
import WORK_IT from "../../client/src/lib/i18n-chat-work-it";
import LIVE_EN from "../../client/src/lib/i18n-live-en";
import LIVE_IT from "../../client/src/lib/i18n-live-it";
import WAITS_IT from "../../client/src/lib/i18n-local-waits-it";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.use({ locale: "en-GB" });
test.describe.configure({ timeout: 120_000 });

const ENGLISH: Record<string, string> = { ...EN, ...WORK_EN, ...SLASH_EN, ...LIVE_EN };
const MOVED: Record<string, string> = { ...WORK_IT, ...SLASH_IT, ...LIVE_IT, ...WAITS_IT, ...BELL_IT };
const KEYS = new Set([...Object.keys(ENGLISH), ...Object.keys(IT), ...Object.keys(MOVED)].filter((key) => key.includes(".")));
/** The Italian of the words that moved, whole sentences: one word alone («Chat») may be the same in both. */
const ITALIAN = new Set(Object.entries(MOVED).filter(([key, said]) => said.length > 6 && said !== ENGLISH[key] && !said.includes("{")).map(([, said]) => said));

/** What is on screen or said to a screen reader, one string each. */
const strings = (page: Page) => page.evaluate(() => {
  const out = new Set<string>();
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (!/^(SCRIPT|STYLE)$/.test(n.parentElement?.tagName ?? "")) out.add(n.textContent!.trim());
  for (const el of document.querySelectorAll("[title], [aria-label], [placeholder]")) for (const a of ["title", "aria-label", "placeholder"]) out.add((el.getAttribute(a) ?? "").trim());
  return [...out].filter(Boolean);
});

async function allEnglish(page: Page, where: string) {
  await expect.poll(async () => (await strings(page)).filter((s) => KEYS.has(s) || ITALIAN.has(s)), { message: `${where}: a bare key or an Italian word`, timeout: 10_000 }).toEqual([]);
}

test("column, foot of the chat, its work, slash commands, «+» and bell", async ({ page, request }) => {
  await request.put(`${E2E_BASE}/api/ui-state/settings`, { data: { language: "en" } });
  await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), language: "en" })));
  const name = `Price list ${Date.now().toString(36)}`;
  const { id } = await createTopic(request, name, { provider: "topics" });
  const sessionKey = `topic:${id.slice(0, 8)}`;
  const asked = await seedMessage(request, { sessionKey, role: "user", content: "How is the list?" });
  await seedMessage(request, { sessionKey, role: "assistant", content: "Two agents are on it.", parentId: asked.id });
  await resetPaneStore(request, [id]);
  const startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
  const rows = ["Photos of the cards", "Texts of the list"].map((agent, i) => ({ kind: "agent", id: `a${i}`, name: agent, runtime: "cli", state: "working", preview: "Read: list.ts", startedAt, lastSignalAt: new Date().toISOString() }));
  await page.route(`**/api/topics/${id}/live-work`, (r) => r.fulfill({ json: { rows } }));
  await page.route("**/api/local-waits*", (r) => r.fulfill({ json: { waits: [{ id: "w1", sessionKey, kind: "file", target: "/srv/list.csv", contains: null, onChange: false, since: startedAt, lastSeen: null, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }] } }));
  try {
    // Not by its link, which opens the chat with the column shut.
    await page.goto("/");
    await page.getByRole("treeitem", { name: new RegExp(name) }).first().click({ timeout: 30_000 });
    await expect(page.getByText("Two agents are on it.").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[aria-label="Topics sidebar"]').or(page.locator("[data-sidebar]")).first()).toBeInViewport();
    await allEnglish(page, "the column and the chat");

    const foot = page.getByTestId("chat-work-row").filter({ visible: true });
    await expect(foot).toBeVisible({ timeout: 20_000 });
    await allEnglish(page, "the foot of the chat");
    await page.getByTestId("chat-work-toggle").filter({ visible: true }).first().click();
    await expect(page.getByTestId("chat-work-panel")).toContainText(ENGLISH["chat.work.title"]!);
    await allEnglish(page, "the work of the chat");
    await page.getByTestId("chat-work-close").click();

    const field = page.getByTestId("composer-card").filter({ visible: true }).locator("textarea, [contenteditable=true]").first();
    await field.click();
    await page.keyboard.type("/");
    await expect(page.getByTestId("slash-menu-row").first()).toBeVisible({ timeout: 15_000 });
    await allEnglish(page, "the slash commands");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");

    await page.getByTestId("composer-add-menu").filter({ visible: true }).click();
    await expect(page.getByTestId("composer-model-row")).toBeVisible();
    await allEnglish(page, "the «+» of the field");
    await page.keyboard.press("Escape");

    await page.getByTestId("inbox-button").click();
    await expect(page.getByTestId("inbox-panel")).toBeVisible();
    await allEnglish(page, "the bell");
  } finally {
    await deleteTopic(request, id).catch(() => {});
    await request.put(`${E2E_BASE}/api/ui-state/settings`, { data: { language: "it" } });
  }
});
