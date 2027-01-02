/**
 * THE WORDS OF THE PHONE'S BOTTOM ROW STAY ON ONE LINE, INSIDE THEIR BUTTON.
 *
 * At 375 the longest one broke in two and hung out of its button. Measured on
 * the glyphs themselves (a Range), not on the box that holds them, which is as
 * wide as the button whatever is written in it. The waiting door has two words:
 * both are read, and the row must not move from one to the other.
 *
 * @covers MOBILE-CHROME-08
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { sessionKeyOf } from "./helpers/attention";
import { waitForLayoutSettled } from "./helpers/layout";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
test.describe.configure({ timeout: 90_000 });

const BAR = '[data-testid="mobile-chrome-bar"]';
const STEP = 6;
/** «Da guardare» at 11px medium in the iPhone's own type. The bench has another one, and a narrower word would prove nothing. */
const IPHONE_WORD = 65.7;

const words = (page: Page) => page.evaluate((sel) => [...document.querySelectorAll<HTMLElement>(`${sel} button`)].map((button) => {
  const label = [...button.querySelectorAll<HTMLElement>("span")].findLast((s) => getComputedStyle(s).position === "absolute" && !!s.textContent && getComputedStyle(s).textAlign === "center" && !s.dataset.notificationCount)!;
  const range = document.createRange();
  range.selectNodeContents(label);
  const text = range.getBoundingClientRect();
  const box = button.getBoundingClientRect();
  return { word: label.textContent, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size, height: text.height, size: parseFloat(getComputedStyle(label).fontSize), left: text.left - box.left, right: box.right - text.right, x: box.left, width: box.width };
}), BAR);

test("every word on one line and inside its button, at 360, 375 and 390, whatever the waiting door says", async ({ page, request }, info) => {
  const { id } = await createTopic(request, "Prezzi in pagina");
  await resetPaneStore(request, [id]);
  try {
    await page.goto(E2E_BASE);
    const door = page.getByTestId("mobile-chrome-waiting");
    await expect(door).toBeVisible({ timeout: 20_000 });
    await expect(door).toContainText("Da guardare", { timeout: 20_000 });
    await page.evaluate(([sel, wanted]) => {
      const pen = document.createElement("canvas").getContext("2d")!;
      pen.font = `500 11px ${getComputedStyle(document.documentElement).getPropertyValue("--font-ui")}`;
      const word = "Da guardare";
      const spacing = (wanted - pen.measureText(word).width) / word.length;
      document.head.appendChild(document.createElement("style")).textContent = `${sel} button > span:last-child { letter-spacing: ${spacing}px; }`;
    }, [BAR, IPHONE_WORD] as const);
    const read = async (word: string) => {
      await expect(door).toContainText(word, { timeout: 20_000 });
      const at: Record<number, number[]> = {};
      for (const width of [360, 375, 390]) {
        await page.setViewportSize({ width, height: 812 });
        await waitForLayoutSettled(page, BAR);
        const row = await words(page);
        expect(row.map((b) => b.word)).toContain(word);
        expect(row).toHaveLength(5);
        for (const [i, b] of row.entries()) {
          const where = `«${b.word}» at ${width}`;
          expect(b.lines, `${where}: one line`).toBe(1);
          expect(b.height, `${where}: as tall as one line`).toBeLessThan(b.size * 1.7);
          expect(b.size, `${where}: no word is smaller than the others`).toBe(row[0]!.size);
          expect(Math.min(b.left, b.right), `${where}: inside its button`).toBeGreaterThanOrEqual(1);
          expect(b.width, `${where}: a finger still fits`).toBeGreaterThanOrEqual(44);
          if (i > 0) expect(b.x - row[i - 1]!.x - row[i - 1]!.width, `${where}: the step stays`).toBeCloseTo(STEP, 0);
        }
        at[width] = row.map((b) => Math.round(b.x));
        if (width === 375) for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          await page.screenshot({ path: info.outputPath(`bar-${word.toLowerCase().replace(" ", "-")}-${colorScheme}.png`) });
        }
      }
      return at;
    };
    const none = await read("Da guardare");
    const asked = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(await sessionKeyOf(request, id))}/open-questions`, { data: { class: "decision", question: "Pubblico i prezzi nuovi?", options: [{ label: "Sì" }, { label: "Domani" }] } });
    expect(asked.ok(), await asked.text()).toBe(true);
    expect(await read("Chat ferme"), "the row does not move when the word changes").toEqual(none);
  } finally {
    await deleteTopic(request, id).catch(() => {});
  }
});
