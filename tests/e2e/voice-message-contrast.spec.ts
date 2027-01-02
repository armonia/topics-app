import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { AA_GRAFICA, AA_TESTO, contrastOf, contrastRatio, effectiveBgOf } from "./helpers/contrast";
import { seedMessage } from "./helpers/seed-messages";
import { silentWav } from "./helpers/silent-wav";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

/**
 * A VOICE MESSAGE READS IN THE BUBBLE IT SITS IN.
 *
 * Its button, bar and times were a fixed white, made for a blue bubble. The
 * bubble became a grey of the theme and in the light one the times were 1.2:1.
 *
 * @covers CONTRAST-01
 */
const PLAYER = '[data-role="user"] [data-testid="voice-player"]';
const TOGGLE = `${PLAYER} [data-testid="voice-player-toggle"]`;
const BAR = `${PLAYER} [data-testid="voice-player-progress"]`;

/** Every pair under its threshold, with its number: empty when the player reads. */
async function tooFaint(page: Page): Promise<string[]> {
  const bubble = await effectiveBgOf(page, '[data-role="user"] .user-bubble');
  const bar = await effectiveBgOf(page, BAR);
  const pairs: [string, number, number][] = [
    ["times", (await contrastOf(page, `${PLAYER} .tabular-nums`)).ratio, AA_TESTO],
    ["button on the bubble", contrastRatio(await effectiveBgOf(page, TOGGLE), bubble), AA_GRAFICA],
    ["sign on the button", (await contrastOf(page, TOGGLE)).ratio, AA_GRAFICA],
    ["bar on the bubble", contrastRatio(bar, bubble), AA_GRAFICA],
    ["played on the bar", contrastRatio(await effectiveBgOf(page, `${BAR} > div`), bar), AA_GRAFICA],
  ];
  return pairs.filter(([, ratio, least]) => ratio < least).map(([what, ratio]) => `${what} ${ratio.toFixed(2)}`);
}

test.describe("a voice message in the person's bubble", () => {
  let topicId = "";
  test.beforeAll(async ({ request }) => {
    topicId = (await createTopic(request, `voice-contrast-${Date.now()}`)).id;
    const up = await request.post(`${E2E_BASE}/api/upload`, { multipart: { file: { name: "note.wav", mimeType: "audio/wav", buffer: silentWav(30) } } });
    expect(up.ok(), `upload: ${up.status()}`).toBe(true);
    const { path } = (await up.json()) as { path: string };
    await seedMessage(request, { sessionKey: `topic:${topicId.slice(0, 8)}`, role: "user", content: `[Voice message: ${path}]` });
  });
  test.afterAll(async ({ request }) => { await deleteTopic(request, topicId); });

  for (const colorScheme of ["light", "dark"] as const) for (const width of [1440, 390]) {
    test(`${colorScheme} ${width}: at rest, under the pointer and playing`, async ({ page, request }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await resetPaneStore(request, [topicId]);
      await page.goto(`/topic/${topicId}`);
      const toggle = page.locator(TOGGLE);
      await expect(toggle).toBeVisible({ timeout: 20_000 });
      expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(colorScheme === "dark");
      await expect.poll(() => tooFaint(page), { message: "at rest" }).toEqual([]);
      await toggle.hover();
      await expect.poll(() => tooFaint(page), { message: "under the pointer" }).toEqual([]);
      await toggle.click();
      await expect.poll(async () => Number(await page.locator(BAR).getAttribute("aria-valuenow")), { timeout: 15_000 }).toBeGreaterThan(0);
      await expect.poll(() => tooFaint(page), { message: "playing" }).toEqual([]);
      await toggle.click();
    });
  }
});
