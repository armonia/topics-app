/**
 * THE INVARIANTS AT EVERY PHONE WIDTH AND ON BOTH SCREEN SHAPES.
 *
 * The baselines (screens.spec.ts) are taken at 402 only: one picture per
 * screen is what an eye can review. The rules that hold on ANY screen
 * (./invariants.ts: no sideways scroll, 44px targets, no overlap, nothing in
 * the safe area, concentric or square corners) cost no picture, so they run
 * here at 375 (the narrowest iPhone in use), 390 and 402, on a round notched
 * screen and on a square one without notch.
 *
 * MRA-03 (the app never breaks sideways) and the settings forms (SETMOB-01)
 * are the two sets that used to be measured at several widths: they are here.
 *
 * @covers LAYOUT-02
 * @covers MOBILE-CHROME-13
 * @covers SETMOB-01
 */
import { test, expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "../e2e/helpers/api-fixtures";
import { E2E_BASE } from "../e2e/helpers/test-server";
import { hermetic } from "../e2e/fixtures/hermetic";
import { openHomePanel, openUserMenuLevel } from "../e2e/helpers/user-menu";
import { IPHONE, SQUARE, expectSoundLayout, forceScreenShape, layoutViolations, type ScreenShape } from "./invariants";

hermetic(test);

const WIDTHS = [375, 390, 402] as const;
const SHAPES: [string, ScreenShape][] = [["round", IPHONE], ["square", SQUARE]];
const DOORS = ["mobile-chrome-board", "mobile-chrome-waiting", "mobile-chrome-search", "mobile-chrome-profile"] as const;
const FORMS = ["plan", "nodes", "providers", "tools", "calendar"] as const;
const FORM_ID = { plan: "topics-menu-plan", nodes: "devices-machines", providers: "", tools: "home-panel-tools", calendar: "home-panel-calendar" };

let ids: string[] = [];

test.beforeAll(async ({ request }) => {
  ids = [(await createTopic(request, "Preventivo cliente")).id];
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  for (const id of ids) await deleteTopic(request, id);
  ids = [];
});

test.beforeEach(async ({ request }) => {
  test.skip(test.info().project.name !== "visual-phone", "widths and notches are the phone's");
  await resetPaneStore(request, ids);
});

async function check(page: Page, view: string, shape: ScreenShape) {
  await forceScreenShape(page, shape);
  await expect(page.locator('[data-testid*="skeleton"]')).toHaveCount(0);
  await expectSoundLayout(page, view, { touch: true, shape });
}

test("a row scrolled out of its list is not in the status band, one drawn in it is", async ({ page }) => {
  await page.setContent(`<body style="margin:0">
    <button style="position:absolute;top:10px;left:0;width:60px;height:44px">band</button>
    <div style="position:absolute;top:100px;left:100px;height:200px;width:200px;overflow-y:auto">
      <button style="display:block;width:60px;height:44px">gone</button><div style="height:600px"></div>
    </div></body>`);
  await page.evaluate(() => { document.querySelector("div")!.scrollTop = 130; });
  const found = await layoutViolations(page, { touch: true, shape: IPHONE });
  expect(found.filter((l) => l.includes("safe area"))).toEqual(["button[band] sits in the safe area (10..54)"]);
});

for (const width of WIDTHS) {
  for (const [shapeName, shape] of SHAPES) {
    test.describe(`${width} ${shapeName}`, () => {
      test.use({ viewport: { width, height: 874 } });

      test(`MRA-03 the app does not break sideways, ${width} ${shapeName}`, async ({ page }) => {
        await page.goto(E2E_BASE);
        await expect(page.getByText("Preventivo cliente").first()).toBeVisible();
        await check(page, `home ${width} ${shapeName}`, shape);
        for (const door of DOORS) {
          await page.goto(E2E_BASE);
          await page.getByTestId(door).tap();
          await check(page, `${door} ${width} ${shapeName}`, shape);
        }
        // Last: the app opens again where it was left, and inside a chat the doors are not there.
        await page.goto(`${E2E_BASE}/tab/chat/${ids[0]}`);
        await expect(page.getByTestId("chat-input-area").first()).toBeVisible();
        await check(page, `chat ${width} ${shapeName}`, shape);
      });

      test(`settings forms, ${width} ${shapeName}`, async ({ page }) => {
        test.info().annotations.push({ type: "spec", description: "SETMOB-01" });
        await page.goto(E2E_BASE);
        await page.getByTestId("mobile-chrome-profile").click();
  await page.getByTestId("profile-home-tools").getByTestId("sidebar-topics-menu").click();
        await expect(page.getByTestId("sidebar-topics-menu-panel")).toBeVisible();
        await check(page, `settings ${width} ${shapeName}`, shape);
        for (const form of FORMS) {
          await page.goto(E2E_BASE);
          await forceScreenShape(page, shape);
          // As screens.spec.ts: the locator the helper hands back is the sheet
          // (`home-panel-providers` by testid matches more than one box).
          const sheet = form === "plan" || form === "nodes" ? await openUserMenuLevel(page, form) : await openHomePanel(page, form);
          await expect(form === "providers" ? page.getByTestId("providers-level") : sheet.getByTestId(`${FORM_ID[form]}-form`)).toBeVisible();
          // The sheet slides up and sizes itself to its content: measure it
          // once its top edge reads the same twice, 250 ms apart.
          let last = NaN;
          await expect.poll(async () => {
            const top = await sheet.evaluate((e) => Math.round(e.getBoundingClientRect().top));
            const same = top === last;
            last = top;
            return same;
          }, { intervals: [250] }).toBe(true);
          if (form === "plan" || form === "nodes") await expect(sheet.getByRole("textbox").first()).toBeVisible();
          // As wide as the screen, inside it.
          const box = await sheet.evaluate((e) => {
            const r = e.getBoundingClientRect();
            return { left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth };
          });
          expect.soft(box, `${form} sheet spans the screen`).toEqual({ left: 0, right: box.vw, vw: box.vw });
          await check(page, `settings ${form} ${width} ${shapeName}`, shape);
        }
      });
    });
  }
}
