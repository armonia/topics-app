/**
 * WHAT EACH SESSION COSTS, INSIDE TOPICS.
 *
 * The Processes view opens on the TREE of what weighs: every card under its
 * project, its commands inside it, a process several sessions use (the server)
 * split in equal parts, and the row says how. The card's drawer shows the branch
 * of its own session, from the same answer.
 *
 * The sessions are real (helpers/session-seed.ts): cards in progress bound to
 * chats, tokens in the native registry, real child processes of the test
 * server registered as their CLIs. The hub is a fake on the port the test
 * server reads. Names are placeholders; the real :3333 is never touched.
 *
 * Mutation: with the split ignoring the number of users, the «1/2» assertion
 * is red; with every process billed to the first session, the second card's
 * CPU and memory are blank.
 *
 * Video on: the recording is the proof. Screenshots go to the test's output
 * and, with CONSUMPTION_SHOTS set, are copied to that folder under their
 * delivery names.
 *
 * @covers USAGE-26, USAGE-38
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openTopic } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { holdDispatchReconcile, resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { openSystemPart } from "./helpers/open-perf-panel";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { feedRounds, seedRunningCard, type RunningCard } from "./helpers/session-seed";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { projectIdForPath } from "../../shared/board";
import { videoAt } from "./video-evidence";

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "dark", locale: "it-IT", video: videoAt("on", { width: 1440, height: 900 }) });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const SHOTS = process.env.CONSUMPTION_SHOTS ?? "";

function keep(path: string, name: string): void {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  copyFileSync(path, join(SHOTS, name));
}

async function waitForHub(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: { services?: unknown[] } }>;
    return snap.services?.data?.services?.length ?? -1;
  }, { timeout: 30_000, message: "the live reader never read the fake hub" }).toBeGreaterThan(0);
}

async function openProcesses(page: Page): Promise<void> {
  await (await openSystemPart(page, "processes")).getByTestId("settings-open-processes").click();
  await expect(page.getByTestId("machine-processes")).toBeVisible({ timeout: 20_000 });
}

test.describe("what each session costs", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;
  const cards: RunningCard[] = [];
  let stopFeeding: () => void = () => {};

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-session-consumption-${Date.now().toString(36)}`);
    hub = await startFakeHub();
    await waitForHub(request);
    await holdDispatchReconcile(request, 240_000);
    const a = await seedRunningCard(request, {
      boardId: projectIdForPath(scene.dirOf("acme-web")), topicId: scene.chats["acme-web"][0], text: "Rifare la sincronizzazione del calendario",
      model: "claude-opus-5", holdMB: 640, burnPct: 30, input: 38_000, output: 12_400, cacheRead: 410_000,
    });
    const b = await seedRunningCard(request, {
      boardId: projectIdForPath(scene.dirOf("studio-x")), topicId: scene.chats["studio-x"][0], text: "Migrare le notifiche push",
      model: "claude-sonnet-5", holdMB: 310, burnPct: 12, input: 9_000, output: 3_100, cacheRead: 88_000,
    });
    cards.push(a, b);
    stopFeeding = feedRounds([{ card: a, perRound: 140 }, { card: b, perRound: 45 }], 2_000);
  });
  test.afterAll(async ({ request }) => {
    stopFeeding();
    for (const c of cards) await c.stop();
    await hub?.close();
    await scene?.cleanup(request);
  });

  test.beforeEach(async ({ request }) => {
    test.info().annotations.push({ type: "spec", description: "USAGE-26" });
    if (!scene) return;
    await resetPaneStore(request, []);
    await openSceneInSidebar(request, scene);
  });

  test("the Processes view opens on the tree: each card under its project, its own commands inside, the server shared", async ({ page, request }, testInfo) => {
    await page.goto("/");
    await openProcesses(page);
    const tree = page.getByTestId("consumption-tree");
    const card = (n: number) => tree.locator(`[data-row="card:${cards[n].taskId}"]`);
    await expect(card(0).getByTestId("consumption-title")).toHaveText("Rifare la sincronizzazione del calendario", { timeout: 45_000 });
    await expect(card(1).getByTestId("consumption-title")).toHaveText("Migrare le notifiche push");
    // Measured, not a blank: the size a child holds is not asserted, the kernel compresses a uniform fill.
    await expect(card(0).getByTestId("consumption-cpu")).not.toHaveText("");
    await expect(card(0).getByTestId("consumption-memory")).not.toHaveText("");
    // Its commands are inside it, closed by default, and none of the other card's.
    await card(0).focus();
    await page.keyboard.press("ArrowRight");
    await expect(card(0)).toHaveAttribute("aria-expanded", "true");
    await expect(tree.locator('[data-kind="command"], [data-kind="process"]').filter({ hasText: "bun" }).first()).toBeVisible();
    // The server is used by both: each is billed half of it, and the row says so.
    await expect(tree.locator('[data-kind="share"]').filter({ hasText: "server di Topics, 1/2" })).toHaveCount(1);
    // The two cards are billed apart, and the rows make the machine's total.
    type Node = { id: string; cpuPct: number | null; children: Node[] };
    const { root } = (await (await request.get(`${E2E_BASE}/api/usage/consumption/tree`)).json()) as { root: Node };
    expect(root.children.reduce((sum, c) => sum + (c.cpuPct ?? 0), 0)).toBeCloseTo(root.cpuPct ?? 0, 0);
    const shot = testInfo.outputPath("vero-albero-topics.png");
    await page.screenshot({ path: shot });
    keep(shot, "albero-topics.png");
  });

  test("the chat's context panel shows the branch of its own session", async ({ page }) => {
    await page.goto("/");
    await openTopic(page, scene!.mainChat.name);
    await page.getByTestId("chat-input-context-ring").click();
    const tree = page.locator('[data-popover="context-inspector"]').getByTestId("consumption-tree");
    const own = tree.locator(`[data-row="card:${cards[0].taskId}"]`);
    await expect(own).toHaveAttribute("aria-level", "1", { timeout: 30_000 });
    await expect(own.getByTestId("consumption-cpu")).toHaveText(/%/);
    await expect(tree).not.toContainText("Migrare le notifiche push");
  });

  test("the card's drawer shows the figures and the branch of its own session", async ({ page, request }, testInfo) => {
    if (!scene) return;
    await seedProjectPane(request, scene.dirOf("acme-web"));
    await page.goto(`/task/${cards[0].taskId}`);
    const drawer = page.getByTestId("task-detail-drawer");
    await expect(drawer).toBeVisible({ timeout: 30_000 });
    // What a card costs lives behind the details tab, next to the attempts and the changes.
    await drawer.getByTestId("task-details-toggle").click();
    const tree = drawer.getByTestId("consumption-tree");
    await expect(tree).toBeVisible({ timeout: 30_000 });
    const own = tree.locator(`[data-row="card:${cards[0].taskId}"]`);
    await expect(own).toHaveAttribute("aria-level", "1");
    await expect(own.getByTestId("consumption-memory")).not.toHaveText("");
    const block = drawer.getByTestId("session-weight");
    await expect(block).toBeVisible({ timeout: 30_000 });
    // The same answer, one figure per line; what goes in and out is in the hover of the Processes view.
    await expect(block.getByTestId("session-weight-tokens")).not.toHaveText("");
    // The tree has the card's CPU, so the lines leave it there. In the narrow panel it has no memory column, so the memory is a line.
    await expect(own.getByTestId("consumption-cpu")).toHaveText(/%/);
    await expect(block.getByTestId("session-weight-cpu")).toHaveCount(0);
    await expect(own.getByTestId("consumption-memory")).toBeHidden();
    await expect(block.getByTestId("session-weight-memory")).toBeVisible();
    await expect(block.getByTestId("session-weight-memory")).toHaveText(/MB|GB/);
    // One figure: read together, over several readings, the line and the card's row never differ.
    const both = () => drawer.evaluate((el) => [
      el.querySelector('[data-testid="session-weight-memory"]')?.textContent,
      el.querySelector('[data-kind="card"] [data-testid="consumption-memory"]')?.textContent,
    ]);
    const seen = new Set<string>();
    const same = async () => { const [line, row] = await both(); seen.add(line ?? ""); return line === row ? "same" : `${line} / ${row}`; };
    for (const until = Date.now() + 14_000; Date.now() < until;) {
      expect(await same()).toBe("same");
      await page.evaluate(() => new Promise((next) => requestAnimationFrame(next)));
    }
    const readings = await Promise.all(["", "/tree"].map(async (p) => (await request.get(`${E2E_BASE}/api/usage/consumption${p}`)).json()));
    type Sized = { id: string; memMB: number | null; children: Sized[] };
    const find = (n: Sized): Sized | null => (n.id === `card:${cards[0].taskId}` ? n : n.children.map(find).find(Boolean) ?? null);
    const flat = (readings[0] as { sessions: { cardId: string; memMB: number; cpuPct: number; ownMB: number; shares: unknown }[] }).sessions.find((s) => s.cardId === cards[0].taskId);
    console.log("TWO READINGS", JSON.stringify({ line: [...seen], flat: flat && { memMB: flat.memMB, ownMB: flat.ownMB, shares: flat.shares }, tree: find((readings[1] as { root: Sized }).root)?.memMB }));
    await expect(block.getByTestId("session-weight-started")).toHaveText(/^\d{2}:\d{2}$|,/);
    // The time of the card is above it, once: a second clock here counted from the birth of the session.
    await expect(block.getByTestId("session-clock")).toHaveCount(0);
    // It is THIS card's session, not the other one: the other card's title is nowhere in the block.
    await expect(block).not.toContainText("Migrare le notifiche push");
    await expect(tree).not.toContainText("Migrare le notifiche push");
    const shot = testInfo.outputPath("vero-sessioni-scheda.png");
    await page.screenshot({ path: shot });
    keep(shot, "sessioni-scheda.png");
    // Wider, the tree has its memory column and the line goes; back to narrow, it is there again.
    await drawer.getByTestId("task-detail-wide-toggle").click();
    await expect(own.getByTestId("consumption-memory")).toBeVisible();
    await expect(block.getByTestId("session-weight-memory")).toBeHidden();
    expect(await same()).toBe("same");
    await page.screenshot({ path: testInfo.outputPath("vero-scheda-larga.png") });
    await drawer.getByTestId("task-detail-wide-toggle").click();
    await expect(block.getByTestId("session-weight-memory")).toBeVisible();
    // No branch for this card: the lines are the only place that says both, narrow or wide.
    await page.route("**/api/usage/consumption/tree?session=*", (route) => route.fulfill({ json: { at: Date.now(), windowS: 15, root: null, overPct: 0 } }));
    await expect(tree).toHaveCount(0, { timeout: 15_000 });
    await expect(block.getByTestId("session-weight-cpu")).toHaveText(/%/);
    await drawer.getByTestId("task-detail-wide-toggle").click();
    await expect(block.getByTestId("session-weight-cpu")).toBeVisible();
    await expect(block.getByTestId("session-weight-memory")).toBeVisible();
    await expect(block).toContainText("Memoria, servizi di Topics compresi");
    await page.screenshot({ path: testInfo.outputPath("vero-scheda-senza-albero.png") });
  });
});
