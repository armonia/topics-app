/**
 * What is read is always true, for the three places `read-states.spec.ts` does
 * not reach: the consumption tree on its first look, the memory figure of the
 * user card, and the usage row of the menu where no quota was read.
 *
 * Mutation: with `useConsumptionTree` asking a second time only once, the
 * first test is red; with the server's tree always on the shared table, the
 * second is, unless that table happened to be about to expire.
 *
 * @covers USAGE-38
 * @covers STATUSLINE-04
 * @covers HUBBR-12
 */
import { expect, type Page } from "@playwright/test";
import type { ConsumptionNode, ConsumptionTreeAnswer } from "../../shared/consumption-tree";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { resetPaneStore } from "./helpers/api-fixtures";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { openProfileMenu } from "./helpers/open-perf-panel";
import { populated, stubIdentity, withMachineNumbers } from "./helpers/identity-stub";
import { stubQuotaRate } from "./helpers/quota-rate";
import { E2E_BASE } from "./helpers/test-server";
import { pressUserCard } from "./helpers/user-card";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 120_000 });

const TREE = "/api/usage/consumption/tree";
const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

const node = (id: string, kind: ConsumptionNode["kind"], title: string | null, cpuPct: number | null, children: ConsumptionNode[] = []): ConsumptionNode => ({
  id, kind, title, cpuPct, memMB: 900, startedAt: null, state: null, reason: null, quotaPct: null, elsewhere: null, count: null, open: null, children,
});
const machine = (cpu: number | null) => node("machine", "machine", null, cpu, [node("other", "other", null, cpu, [node("program:b", "program", "Browser", cpu)])]);
const answer = (cpu: number | null): ConsumptionTreeAnswer => ({ at: Date.now(), windowS: cpu === null ? null : 4, root: machine(cpu), overPct: null });

async function openProcesses(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "processes" } }));
    return document.querySelector('[data-testid="consumption-tree"]') !== null;
  }), { timeout: 20_000 }).toBe(true);
}

test.beforeEach(async ({ page }) => { await resetPaneStore(page.request, []); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); });

for (const size of SIZES) {
  test(`${size.width}: the first look asks again until an answer has its CPU, without waiting for the next round`, async ({ page }) => {
    const asked: number[] = [];
    await page.route((url) => url.pathname === TREE, (route) => route.fulfill({ json: answer(asked.push(Date.now()) < 3 ? null : 12) }));
    await page.setViewportSize(size);
    await goToApp(page);
    await openProcesses(page);
    const tree = page.getByTestId("consumption-tree");
    await expect(tree).toContainText("Lettura in corso");
    await expect(tree.getByTestId("consumption-row").first()).toBeVisible({ timeout: 10_000 });
    // Two empty answers, 1.2 s each: the round of 4 s would bring the third one later than this.
    expect(asked[2]! - asked[0]!).toBeLessThan(3_700);
  });

  test(`${size.width}: a slow tree says it is reading, a refused one says so with «Riprova», which reads it`, async ({ page }) => {
    let mode: "slow" | "fail" | "answer" = "slow";
    await page.route((url) => url.pathname === TREE, async (route) => {
      if (mode === "slow") {
        await new Promise((r) => setTimeout(r, 4_000));
        mode = "fail";
      }
      await (mode === "answer" ? route.fulfill({ json: answer(12) }) : route.fulfill({ status: 500, json: { error: "ps failed" } })).catch(() => {});
    });
    await page.setViewportSize(size);
    await goToApp(page);
    await openProcesses(page);
    const tree = page.getByTestId("consumption-tree");
    await expect(tree).toContainText("Lettura in corso");
    await expect(tree.getByTestId("consumption-unread")).toHaveCount(0);
    await expect(tree.getByTestId("consumption-unread")).toContainText("il server non risponde", { timeout: 20_000 });
    await expect(tree).not.toContainText("non si leggono");
    mode = "answer";
    await tree.getByTestId("consumption-again").click();
    await expect(tree.getByTestId("consumption-row").first()).toBeVisible({ timeout: 10_000 });
    await expect(tree.getByTestId("consumption-unread")).toHaveCount(0);
  });
}

test("the server's own second answer has its CPU, a second after the first", async ({ request }) => {
  const read = async () => (await (await request.get(`${E2E_BASE}${TREE}`)).json()) as ConsumptionTreeAnswer;
  await read();
  // The wait IS the window: two tables closer than a second give no CPU.
  const from = Date.now();
  await expect.poll(() => Date.now() - from, { intervals: [100] }).toBeGreaterThan(1_200);
  expect((await read()).windowS).not.toBeNull();
});

test("the memory figure of the card opens Processes, the rest of the card its menu", async ({ page }) => {
  await page.setViewportSize(SIZES[0]!);
  await withMachineNumbers(page);
  await stubIdentity(page, populated());
  await page.goto("/");
  const card = page.getByTestId("identity-me-profile");
  const memory = card.getByTestId("figure-memory");
  await expect(memory).toHaveAttribute("title", /^Memoria usata da Topics.*apre Processi/, { timeout: 20_000 });
  await expect(async () => {
    await memory.click();
    await expect(page.getByTestId("machine-processes")).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByTestId("consumption-tree")).toBeVisible();
  await expect(page.getByTestId("profile-menu")).toHaveCount(0);
  await pressUserCard(card);
  await expect(page.getByTestId("profile-menu")).toBeVisible();
  // With the menu open the figure still leads there, and the menu goes.
  await memory.click();
  await expect(page.getByTestId("profile-menu")).toHaveCount(0);
  await expect(page.getByTestId("machine-processes")).toBeVisible();
});

test.describe("the usage row of the menu", () => {
  let hub: FakeHub | null = null;
  test.beforeAll(async () => { hub = await startFakeHub(); });
  test.afterAll(async () => { await hub?.close(); });

  for (const size of SIZES) {
    test(`${size.width}: with no quota read it says the tokens alone, never a dash`, async ({ page }) => {
      await page.route("**/api/usage/quota-rate", (route) => route.fulfill({ json: { pointsPerUsd: null } }));
      await page.setViewportSize(size);
      await goToApp(page);
      await openProfileMenu(page);
      await expect(page.getByTestId("menu-usage-tail")).toHaveText(/^oggi [\d,]+ [Mk] tok$/, { timeout: 20_000 });
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await stubQuotaRate(page);
      await page.reload();
      await openProfileMenu(page);
      await expect(page.getByTestId("menu-usage-tail")).toHaveText(/^oggi [\d,]+ [Mk] tok · ≈[\d,.]+% sett\.$/, { timeout: 20_000 });
    });
  }
});
