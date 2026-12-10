/**
 * THE KEY SCREENS, AS PICTURES.
 *
 * Each state is opened with fixed data and a frozen clock, checked against the
 * invariants that hold on every screen (./invariants.ts), then compared with
 * its baseline png. A deliberate change (an icon that moves) is closed by
 * regenerating the baselines, `bun run test:visual:update` or the
 * `aggiorna-screenshot` label on the PR, without touching this file. An
 * accidental one (8px of margin nobody asked for) is red, with the diff
 * attached to the PR.
 *
 * Runs ONLY in the pinned Playwright image (.github/workflows/visual.yml):
 * pixels from another machine are another font stack, and a baseline made on
 * a Mac would be red everywhere else.
 *
 * @covers LAYOUT-02
 */
import { test, expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "../e2e/helpers/api-fixtures";
import { seedMessage } from "../e2e/helpers/seed-messages";
import { E2E_BASE } from "../e2e/helpers/test-server";
import { waitForLayoutSettled } from "../e2e/helpers/layout";
import { hermetic } from "../e2e/fixtures/hermetic";
import { IPHONE, expectSoundLayout, forceScreenShape } from "./invariants";

hermetic(test);

/** The day every relative date on screen is computed from. */
const NOW = new Date("2026-12-01T09:00:00+01:00");
const TOPICS = ["Preventivo cliente", "Bug del login", "Note di rilascio", "Riunione di lunedì"];

let ids: string[] = [];
let chatId = "";

test.beforeAll(async ({ request }) => {
  for (const name of TOPICS) ids.push((await createTopic(request, name, { projectPath: process.cwd() })).id);
  chatId = ids[0];
  const res = await request.get(`${E2E_BASE}/api/topics`);
  const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
  const sessionKey = Object.values(topics).find((t) => t.id === chatId)!.sessionKey;
  await seedMessage(request, { sessionKey, role: "user", content: "Prepara il preventivo per il cliente di Milano" });
  await seedMessage(request, {
    sessionKey,
    role: "assistant",
    content: "Fatto. Tre voci:\n\n- analisi, 2 giorni\n- sviluppo, 8 giorni\n- rilascio, 1 giorno\n\n```ts\nconst totale = 11;\n```",
  });
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  for (const id of ids) await deleteTopic(request, id);
  ids = [];
});

test.beforeEach(async ({ page, request }) => {
  await resetPaneStore(request, ids);
  await page.clock.setFixedTime(NOW);
});

const isPhone = () => test.info().project.name === "visual-phone";

async function settle(page: Page) {
  if (isPhone()) await forceScreenShape(page, IPHONE);
  await page.evaluate(() => document.fonts.ready);
  await waitForLayoutSettled(page);
}

async function shoot(page: Page, view: string) {
  await expectSoundLayout(page, view, { touch: isPhone(), shape: isPhone() ? IPHONE : undefined });
  await expect(page).toHaveScreenshot(`${view}.png`);
}

/** The phone opens its screens from the bottom bar; the desktop from the address. */
const PHONE_DOORS = [
  ["board", "mobile-chrome-board"],
  ["waiting", "mobile-chrome-waiting"],
  ["search", "mobile-chrome-search"],
  ["profile", "mobile-chrome-profile"],
] as const;

test("home", async ({ page }) => {
  await page.goto(E2E_BASE);
  await expect(page.getByText(TOPICS[1]).first()).toBeVisible();
  await settle(page);
  await shoot(page, "home");
});

test("chat", async ({ page }) => {
  await page.goto(`${E2E_BASE}/tab/chat/${chatId}`);
  await expect(page.getByText("Prepara il preventivo")).toBeVisible();
  await settle(page);
  await shoot(page, "chat");
});

test("settings", async ({ page }) => {
  await page.goto(E2E_BASE);
  await expect(page.getByText(TOPICS[1]).first()).toBeVisible();
  await page.keyboard.press("Control+,");
  await expect(page.getByTestId("sidebar-topics-menu-panel")).toBeVisible();
  await settle(page);
  await shoot(page, "settings");
});

for (const [view, door] of PHONE_DOORS) {
  test(`phone ${view}`, async ({ page }) => {
    test.skip(!isPhone(), "the bottom bar exists only on the phone");
    await page.goto(E2E_BASE);
    await settle(page);
    await page.getByTestId(door).tap();
    await settle(page);
    await shoot(page, view);
  });
}
