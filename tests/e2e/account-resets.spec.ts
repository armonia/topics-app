/**
 * QUOTA RESETS ON THE ACCOUNT CARDS (HUBBR-23).
 *
 * In «Account e quote» the card of an account with resets says how many are
 * left and when the first lapses; «Usa un reset» asks first and spends one
 * through the server. An account at zero keeps the row, in grey, without the
 * button; an account whose plan has none has no row. The hub is a fake: no
 * real reset is ever spent.
 *
 * The screenshots at 375, 768, 1440 and 3440, light and dark, are the card's
 * visual proof (test-results/visual-proof).
 *
 * @covers HUBBR-23
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE } from "./helpers/test-server";
import { stubQuotaRate } from "./helpers/quota-rate";

hermetic(test);
test.beforeEach(({ page }) => stubQuotaRate(page));
test.describe.configure({ mode: "serial", timeout: 150_000 });

const SHOTS = "test-results/visual-proof";
/** 3 December and 9 December 2030, noon UTC, in the hub's unix seconds. */
const FIRST_END = Date.UTC(2030, 11, 3, 12) / 1000;
const overview = () => ({
  providers: [
    { id: "codex", accounts: [{ label: "codex@example.com", resetCredits: { available: 2, credits: [{ expiresAt: FIRST_END + 6 * 86_400 }, { expiresAt: FIRST_END }] } }] },
    { id: "claude", accounts: [{ label: "riserva@example.com", resetCredits: { available: 0, credits: [] } }, { label: "lavoro@example.com", resetCredits: null }] },
  ],
});

const PANE = "accounts-pane";
const claude = (page: Page, name: string) => page.getByTestId(PANE).locator(`[data-testid="account-card"][data-account="${name}"]`);
const codex = (page: Page) => page.getByTestId(PANE).locator('[data-testid="metered-card"][data-provider="codex"]');
const row = (card: ReturnType<typeof claude>) => card.getByTestId("account-resets");

async function openPane(page: Page): Promise<void> {
  await goToApp(page);
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "accounts" } }));
    return document.querySelector('[data-testid="accounts-pane"]') !== null;
  }), { timeout: 20_000 }).toBe(true);
}

test.describe("quota resets on the account cards", () => {
  let hub: FakeHub | null = null;

  test.beforeAll(async ({ request }) => {
    hub = await startFakeHub();
    await expect.poll(async () => {
      const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: unknown[] }>;
      return snap.pace?.data?.length ?? -1;
    }, { timeout: 30_000, message: "the live reader never read the fake hub" }).toBe(3);
  });
  test.afterAll(async () => { await hub?.close(); });
  test.beforeEach(async ({ request }) => {
    hub!.answersOverride = { overview: overview() };
    hub!.posts.length = 0;
    await resetPaneStore(request, []);
  });

  test("the row shows where the plan has resets, the button only where one is left, and using asks first", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openPane(page);

    const two = row(codex(page));
    await expect(two).toContainText("Reset disponibili: 2 · il primo scade il 03/12", { timeout: 20_000 });
    // The nearest expiry of all the accounts, on top, without opening any card.
    await expect(page.getByTestId("accounts-next-reset")).toHaveText("Primo reset in scadenza: codex@example.com, il 03/12 (disponibili: 2).");
    const zero = row(claude(page, "prof-b"));
    await expect(zero).toHaveText("Reset disponibili: 0");
    await expect(zero.getByTestId("account-resets-use")).toHaveCount(0);
    await expect(claude(page, "prof-a")).toBeVisible();
    await expect(row(claude(page, "prof-a"))).toHaveCount(0);

    // Cancel: nothing leaves.
    await two.getByTestId("account-resets-use").click();
    const ask = page.getByRole("dialog").or(page.getByRole("alertdialog"));
    await expect(ask).toContainText("Non si può annullare");
    await page.screenshot({ path: `${SHOTS}/account-resets-confirm.png` });
    await ask.getByRole("button", { name: "Annulla" }).click();
    await expect(ask).toHaveCount(0);
    expect(hub!.posts).toEqual([]);

    await two.getByTestId("account-resets-use").click();
    await ask.getByRole("button", { name: "Usa un reset" }).click();
    await expect(two.getByTestId("account-resets-outcome")).toHaveAttribute("data-outcome", "used");
    await expect(two).toHaveAttribute("data-available", "1");
    expect(hub!.posts).toEqual([{ path: "reset-credits/use", provider: "codex", account: "codex@example.com" }]);
  });

  for (const width of [375, 768, 1440, 3440]) {
    for (const scheme of ["light", "dark"] as const) {
      test(`the rows at ${width}, ${scheme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width < 800 ? 900 : 1000 });
        await page.emulateMedia({ colorScheme: scheme });
        await openPane(page);
        await expect(row(codex(page))).toBeVisible({ timeout: 20_000 });
        await row(codex(page)).scrollIntoViewIfNeeded();
        const overflow = await page.getByTestId(PANE).evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow, "no sideways scroll").toBeLessThanOrEqual(0);
        // The whole pane in one picture: the viewport grows by what it scrolls.
        const hidden = await page.getByTestId(PANE).evaluate((el) => el.scrollHeight - el.clientHeight);
        await page.setViewportSize({ width, height: (width < 800 ? 900 : 1000) + Math.max(0, hidden) });
        await page.screenshot({ path: `${SHOTS}/account-resets-${width}-${scheme}.png` });
      });
    }
  }
});
