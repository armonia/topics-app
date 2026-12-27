/**
 * NEWTAB-ARC over the page: the field is the only one there and holds the caret
 * from its first frame, so having it paints nothing around it.
 *
 * @covers NEWTAB-ARC-06
 */
import { test, expect } from "./fixtures/browser-v2.fixture";
import { mkdirSync } from "node:fs";
import {
  resetProjectPanes,
  seedProjectInnerPanes,
  seedProjectPane,
  closeAllBrowserContexts,
} from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { openNewTabPane } from "./helpers/newtab-open";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.describe("newtab-arc focus", () => {
  let tmpDir = "";
  let contextId = "";

  test.beforeAll(() => {
    tmpDir = canonicalTmpDir("e2e-newtab-arc-focus");
    mkdirSync(tmpDir, { recursive: true });
  });

  test.afterAll(async ({ request }) => {
    await closeAllBrowserContexts(request);
    if (tmpDir) removeTmpDir(tmpDir);
  });

  test.beforeEach(async ({ request }) => {
    contextId = `arc-focus-${Date.now()}`;
    await resetProjectPanes(request, tmpDir);
    await seedProjectInnerPanes(request, tmpDir, [{ id: `browser:${contextId}`, type: "browser", title: "Browser" }]);
    await seedProjectPane(request, tmpDir);
  });

  test("NEWTAB-ARC-06h: over the page the caret draws no frame around the field", async ({ page, browserProcessPageV2 }) => {
    test.info().annotations.push({ type: "spec", description: "NEWTAB-ARC-06" });
    await openNewTabPane(page, browserProcessPageV2, tmpDir, contextId);
    await page.keyboard.press("ControlOrMeta+k");
    const input = page.getByTestId("command-palette").getByTestId("browser-new-tab-input");
    await expect(input).toBeFocused();
    // The field and every box around it up to the dialog: what the focus paints, wherever it is written.
    const edges = () => input.evaluate((el) => {
      const out: string[] = [];
      for (let n: Element | null = el; n && n.getAttribute("role") !== "dialog"; n = n.parentElement) {
        const s = getComputedStyle(n);
        out.push([s.outlineStyle, s.boxShadow, s.borderTopColor, s.borderBottomColor, s.borderLeftColor].join(" | "));
      }
      return out;
    });
    const held = await edges();
    expect(held.length).toBeGreaterThan(3);
    await input.evaluate((el) => (el as HTMLElement).blur());
    expect(held).toEqual(await edges());
  });
});
