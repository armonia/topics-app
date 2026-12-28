/**
 * LAYOUT-FOCUS-01: the only field of its surface draws nothing when it takes the
 * focus, any other draws one line over its border and a soft halo around it. Read as a
 * difference between with and without the focus, on the field and the boxes
 * around it, so a mark drawn by any of them is seen.
 */
import { expect, test, type Locator } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

let chat: string;
test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "LAYOUT-FOCUS-01" });
  chat = (await createTopic(request, "E2E-FieldFocus")).id;
  await resetPaneStore(request, [chat]);
});
test.afterEach(async ({ request }) => { await deleteTopic(request, chat); });

/** What the focus adds, field first then five boxes up: outline, ring or shadow, border. */
async function markOf(field: Locator): Promise<string[]> {
  const read = () => field.evaluate((node) => {
    const out: string[] = [];
    for (let el: Element | null = node, i = 0; el && i < 6; el = el.parentElement, i++) {
      const s = getComputedStyle(el);
      out.push([s.outlineStyle === "none" ? "none" : `${s.outlineStyle} ${s.outlineWidth} ${s.outlineOffset}`, s.boxShadow, s.borderTopColor].join(" | "));
    }
    return out;
  });
  const settled = async () => {
    let last = await read();
    await expect.poll(async () => { const now = await read(); const same = now.join() === last.join(); last = now; return same; }, { intervals: [200, 200, 200] }).toBe(true);
    return last;
  };
  await field.focus();
  await expect(field).toBeFocused();
  const on = await settled();
  await field.blur();
  const off = await settled();
  return on.flatMap((line, i) => (line === off[i] ? [] : [`${i}: ${line.split(" | ")[0]}${line.split(" | ")[1] === off[i].split(" | ")[1] ? "" : " + shadow"}${line.split(" | ")[2] === off[i].split(" | ")[2] ? "" : " + border"}`]));
}

test("the message of a chat draws nothing around it", async ({ page }) => {
  await goToApp(page);
  expect(await markOf(page.getByTestId("chat-message-input"))).toEqual([]);
});

test("the text of a new task draws nothing around it", async ({ page }) => {
  await goToApp(page);
  await page.getByTestId("new-tab-button").first().click();
  await page.getByTestId("new-tab-create-board").click();
  expect(await markOf(page.getByPlaceholder("Descrivi un task per l'agent"))).toEqual([]);
});

test("a field among others draws one line over its border, and a halo", async ({ page }) => {
  await goToApp(page);
  await page.getByTestId(`pane-tab-${chat}`).click({ button: "right" });
  await page.getByTestId("tab-sheet").getByRole("menuitem", { name: "Impostazioni della chat" }).click();
  expect(await markOf(page.getByRole("dialog").getByRole("textbox").first())).toEqual(["0: solid 1px -1px + shadow"]);
});

test("with forced colours every field keeps a line, the only one of its surface too", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "WebKit has no forced colours to emulate");
  await page.emulateMedia({ forcedColors: "active" });
  await goToApp(page);
  expect((await markOf(page.getByTestId("chat-message-input")))[0]).toMatch(/^0: solid 1px -1px/);
  await page.getByTestId(`pane-tab-${chat}`).click({ button: "right" });
  await page.getByTestId("tab-sheet").getByRole("menuitem", { name: "Impostazioni della chat" }).click();
  // The system takes the halo away with every shadow: the line is what stays.
  // (The system may tint the border too, in its own colour.)
  const [mark, ...around] = await markOf(page.getByRole("dialog").getByRole("textbox").first());
  expect(mark).toMatch(/^0: solid 1px -1px/);
  expect(mark).not.toContain("shadow");
  expect(around).toEqual([]);
});
