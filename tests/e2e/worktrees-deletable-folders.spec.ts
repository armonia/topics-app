/**
 * worktrees-deletable-folders.spec.ts: the «folders agents may delete» field of
 * the Worktrees form (card 047a51be).
 *
 * Proved, with a before and an after shot at a phone and a desktop width:
 *   1. the field is empty by default;
 *   2. a refused entry (the filesystem root) shows the line and writes nothing;
 *   3. a valid folder is kept, also after a reload.
 *
 * @covers PERSON-SIG-10
 */
import { test as base, expect, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openHomePanel } from "./helpers/user-menu";
import { E2E_BASE } from "./helpers/test-server";

const test = base;
hermetic(test);

const WIDTHS = [{ name: "390", width: 390, height: 844 }, { name: "1440", width: 1440, height: 900 }];

async function openField(page: Page) {
  await goToApp(page);
  const panel = await openHomePanel(page, "worktrees");
  const field = panel.getByTestId("agent-deletable-folders").locator("textarea");
  await field.scrollIntoViewIfNeeded();
  await expect(field).toBeVisible({ timeout: 15_000 });
  return { panel, field };
}

for (const w of WIDTHS) {
  test.describe(`cartelle cancellabili a ${w.name} px`, () => {
    test.use({ viewport: { width: w.width, height: w.height } });
    test.afterAll(async ({ request }) => {
      await request.put(`${E2E_BASE}/api/app-settings`, { data: { agentDeletableFolders: null } }).catch(() => {});
    });

    test("PERSON-SIG-10: vuoto di default, la radice è rifiutata, una cartella valida resta", async ({ page, request }, testInfo) => {
      await request.put(`${E2E_BASE}/api/app-settings`, { data: { agentDeletableFolders: null } });
      const { panel, field } = await openField(page);
      await expect(field).toHaveValue("");
      await page.screenshot({ path: testInfo.outputPath(`prima-${w.name}.png`) });

      await field.fill("/");
      await field.blur();
      await expect(panel.getByText(/Non salvato|Not saved/)).toBeVisible();
      const refused = await (await request.get(`${E2E_BASE}/api/app-settings`)).json();
      expect(refused.settings.agentDeletableFolders).toBeNull();

      await field.fill("/srv/offload-e2e");
      await field.blur();
      await expect.poll(async () => (await (await request.get(`${E2E_BASE}/api/app-settings`)).json()).settings.agentDeletableFolders).toBe("/srv/offload-e2e");
      await page.screenshot({ path: testInfo.outputPath(`dopo-${w.name}.png`) });

      const reopened = await openField(page);
      await expect(reopened.field).toHaveValue("/srv/offload-e2e");
    });
  });
}
