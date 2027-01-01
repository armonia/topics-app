/**
 * A CHOICE THAT STAYS ON ONE LINE IN ITS TRIGGER STAYS ON ONE LINE IN THE LIST.
 *
 * The list has a tick beside its words and the trigger does not: as wide as the
 * trigger, it broke the line the trigger held, and a longer choice than the one
 * in force broke too. Measured on every dropdown of three sections of Settings,
 * which are the app's one `Select`, at the three widths; the list never leaves
 * the window.
 *
 * @covers MENU-01
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openPlace } from "./helpers/settings-section";

hermetic(test);

/** The widest line a list promises to hold: a panel less the tick and the room around the words. */
const LINE = 420 - 51;

test("MENU-01l: no choice breaks in the list if it holds in the trigger, and the list stays in the window", async ({ page }) => {
  test.setTimeout(150_000);
  await goToApp(page);
  let wider = 0;
  for (const [width, height] of [[375, 812], [834, 1112], [1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    let seen = 0;
    for (const section of ["appearance", "notifications", "agents"]) {
      await openPlace(page, section);
      const triggers = page.getByTestId("settings-body").locator('button[role="combobox"]:enabled');
      // A section reads its values before it draws its choices.
      await expect(triggers.first()).toBeVisible({ timeout: 15_000 });
      for (let i = 0; i < await triggers.count(); i++) {
        const trigger = triggers.nth(i);
        const name = `${width} ${section} ${await trigger.getAttribute("aria-label")}`;
        await trigger.scrollIntoViewIfNeeded();
        const closed = (await trigger.boundingBox())!.width;
        await trigger.click();
        const list = page.getByRole("listbox");
        await expect(list, name).toBeVisible();
        const box = (await list.boundingBox())!;
        expect(box.x, name).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, name).toBeLessThanOrEqual(width);
        const choices = await list.getByRole("option").evaluateAll((rows) => rows.map((row) => {
          const words = row.querySelector("span > span")!;
          const pen = document.createElement("canvas").getContext("2d")!;
          const { fontWeight, fontSize, fontFamily } = getComputedStyle(words);
          pen.font = `${fontWeight} ${fontSize} ${fontFamily}`;
          const range = document.createRange();
          range.selectNodeContents(words);
          return { text: words.textContent ?? "", natural: pen.measureText(words.textContent ?? "").width, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
        }));
        const held = choices.filter((c) => c.natural <= Math.min(LINE, width - 2 * 8 - 51));
        expect(held.filter((c) => c.lines > 1).map((c) => c.text), name).toEqual([]);
        wider += held.filter((c) => c.natural + 37 > closed).length;
        seen += held.length;
        await page.keyboard.press("Escape");
        await expect(list).toHaveCount(0);
      }
    }
    expect(seen, `choices measured at ${width}`).toBeGreaterThan(10);
  }
  // The case that used to break is among those measured.
  expect(wider).toBeGreaterThan(0);
});
