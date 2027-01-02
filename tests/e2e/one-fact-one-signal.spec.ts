/**
 * ONE FACT, ONE SIGNAL (LAYOUT-51): a question lights its row and its tab while the
 * agent works too, with the sign of work still by the name; a chat that waits is one
 * neutral line with the hourglass at its head, which says for what under the pointer, in
 * the words of the line over its field; a shut project says the most urgent of what it holds.
 *
 * @covers LAYOUT-51, CHAT-WORK-02, ATTN-12
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerPanes } from "./helpers/api-fixtures";
import { attentionUpdated, sessionKeyOf } from "./helpers/attention";
import { dropRowScene, openRowScene, PHOTOS, QUESTION, RECIPES, ROWS, seedRowScene, SHOP, type RowScene } from "./helpers/row-scene";
import { E2E_BASE } from "./helpers/test-server";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);
test.setTimeout(90_000);

let scene: RowScene;
test.beforeAll(async ({ request }) => { scene = await seedRowScene(request); });
test.afterAll(async ({ request }) => { await dropRowScene(request, scene); });

const WAITS = "Aspetta: PR #812, Foto delle schede";
/** One chat waits for a pull request and a card; the one of a folded project for an hour. */
const verdicts = () => [
  { type: "close-state:updated", topicId: scene.ids[ROWS.still], state: { phase: "waiting", handoff: null, waits: [{ key: "pr:a/b#812", kind: "pr", label: "", repo: "a/b", prNumber: 812 }, { key: "card:x", kind: "card", label: "Foto delle schede" }] } },
  { type: "close-state:updated", topicId: scene.ids["Importa le ricette dal vecchio sito"], state: { phase: "waiting", handoff: null, waits: [{ key: "time:1", kind: "time", label: "", at: new Date(Date.now() + 3 * 3_600_000).toISOString() }] } },
];
const states = () => [attentionUpdated(`topic:${scene.ids["Importa le ricette dal vecchio sito"]}`, { state: "finished", lit: false })];

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });
const lead = (scope: Locator) => scope.getByTestId("row-lead-sign");
/** The ground of a box, as drawn. */
const ground = (scope: Locator) => scope.evaluate((el) => getComputedStyle(el).backgroundColor);
const AMBER = "rgb(255, 167, 38)";

for (const view of [{ name: "288", width: 1440, height: 900, column: 288, touch: false }, { name: "375", width: 375, height: 812, column: undefined, touch: true }]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`the same fact, the same signal on the rows: ${view.name} ${colorScheme}`, async ({ browser, request }, info) => {
      const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, colorScheme });
      const page = await context.newPage();
      try {
        const live = await openRowScene(page, request, scene, { width: view.column, states: states() });
        await expect(row(page, ROWS.still)).toHaveAttribute("data-row-state", "still");
        const atRest = (await row(page, ROWS.still).boundingBox())!.height;
        for (const frame of verdicts()) live.send(frame);

        const going = row(page, ROWS.both);
        await expect(going).toHaveAttribute("data-row-state", "needs-you");
        await expect(going.getByTestId("row-ask")).toContainText("Ti chiede: Tengo il vecchio colore dei pulsanti?");
        await expect(going.getByTestId("row-working"), "it asks and works: both are read").toBeVisible();
        const stopped = row(page, ROWS.asks);
        await expect(stopped.getByTestId("row-ask")).toContainText(QUESTION);
        await expect(stopped.getByTestId("row-working")).toHaveCount(0);
        expect([await ground(going), await ground(stopped)]).toEqual([AMBER, AMBER]);
        // The bell of a stopped agent, the question of one that goes on.
        await expect(lead(stopped)).not.toHaveAttribute("data-going", "true");
        await expect(stopped.locator(".lucide-bell-ring")).toHaveCount(1);
        await expect(going.locator(".lucide-message-circle-question-mark, .lucide-message-circle-question")).toHaveCount(1);

        // The second line has the row's whole width, and the name its sixteen letters beside the pills.
        for (const asks of [going, stopped]) {
          const [second, box] = [(await asks.locator(".row-second").boundingBox())!, (await asks.boundingBox())!];
          expect(box.x + box.width - second.x - second.width, "from the second line to the row's edge").toBeLessThanOrEqual(12);
          const pills = await asks.locator(".row-count").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).filter((r) => r.width > 5).map((r) => r.bottom));
          for (const bottom of pills) expect(bottom, "no pill over the second line").toBeLessThanOrEqual(second.y + 2.5);
        }
        const waits = row(page, ROWS.still);
        await expect(waits).toHaveAttribute("data-row-state", "waiting");
        await expect(lead(waits)).toHaveClass(/lucide-hourglass/);
        // One line of words, as tall as a row at rest: what it waits for is the hourglass's to say.
        await expect(waits.locator(".row-second")).toHaveCount(0);
        await expect(waits).not.toContainText("Aspetta");
        await expect(waits.getByRole("img", { name: `${ROWS.still} · ${WAITS}`, exact: true })).toHaveAttribute("title", `${ROWS.still} · ${WAITS}`);
        expect((await waits.boundingBox())!.height, "as tall as it was at rest").toBeCloseTo(atRest, 1);
        expect(await ground(waits), "a wait has no colour").not.toBe(AMBER);
        await expect(waits.getByTestId("row-end")).not.toHaveAttribute("data-fill", /./);

        const shut = page.locator(".row-card", { has: page.getByTestId(`project-toggle-${RECIPES}`) });
        await expect(shut.locator('.state-sign[data-state="waiting"]')).toHaveCount(1);

        // The signs at the head of the rows of one level stand on one line.
        const xs = await Promise.all([lead(stopped), lead(waits), lead(row(page, ROWS.failed))].map(async (l) => (await l.boundingBox())!.x));
        expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.1);
        await page.screenshot({ path: info.outputPath(`rows-${view.name}-${colorScheme}.png`) });

        // The line over the field says the same wait, in the same words, with the same sign.
        await waits.click();
        const line = page.getByTestId("chat-work-row").filter({ visible: true });
        await expect(line.getByTestId("chat-standing")).toHaveText(WAITS, { timeout: 15_000 });
        await expect(line.locator('[data-fact="waiting"]')).toHaveClass(/lucide-hourglass/);
      } finally { await context.close(); }
    });
  }
}

test("whoever waits has the hourglass: a pinned project, a pinned chat, a shut folder, a terminal", async ({ browser, request }, info) => {
  const sidebar = (pinnedItems: string[]) => request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems, pinnedLayout: [] } });
  const FOLDER = "Foto e archivi";
  const made = await request.post(`${E2E_BASE}/api/sidebar-folders`, { data: { name: FOLDER, items: [`project:${scene.path(PHOTOS)}`] } });
  expect(made.status(), await made.text()).toBe(201);
  const { folderId } = (await made.json()) as { folderId: string };
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    const photos = scene.ids["Doppioni nella cartella estate"]!;
    const background = [{ id: "b", kind: "bash", label: "build", startedAt: new Date().toISOString() }];
    // The list of the terminals is staged: a machine that cannot open one draws the row all the same.
    const name = "Server del negozio", terminalPane = { id: `terminal:${scene.terminal}`, type: "terminal", title: name };
    const session = { id: scene.terminal, name, type: "claude-code", cwd: scene.path(SHOP), command: "claude", clients: 0, createdAt: new Date().toISOString() };
    await seedProjectInnerPanes(request, scene.path(SHOP), [terminalPane]);
    await page.route("**/api/terminal/sessions", (route) => route.request().method() === "GET" ? route.fulfill({ json: [session] }) : route.fallback());
    const live = await openRowScene(page, request, scene, { width: 288, states: [...states(), attentionUpdated(`terminal:${scene.terminal}`, { state: "working", background })] });
    await sidebar([`project:${scene.path(RECIPES)}`, scene.ids[ROWS.still]!]);
    await page.reload();
    const tile = (name: string) => page.getByTestId("pinned-tile").and(page.getByLabel(name, { exact: true }));
    await expect(tile(RECIPES)).toBeVisible({ timeout: 30_000 });
    const hour = { key: "time:2", kind: "time", label: "", at: new Date(Date.now() + 3 * 3_600_000).toISOString() };
    for (const frame of [...verdicts(), { ...verdicts()[1]!, topicId: photos, state: { ...verdicts()[1]!.state, waits: [hour] } }]) live.send(frame);

    const hourglass = (scope: Locator, says: string | RegExp) => scope.locator('[role="img"]:has(.lucide-hourglass)').and(page.getByTitle(says));
    await expect(hourglass(tile(RECIPES), `${RECIPES} · In attesa`), "the tile of a project whose chat waits").toBeVisible({ timeout: 15_000 });
    await expect(hourglass(tile(ROWS.still), `${ROWS.still} · ${WAITS}`), "the tile of a chat says for what").toBeVisible();
    const fold = page.getByTestId(`folder-chevron-${FOLDER}`);
    if ((await fold.getAttribute("aria-expanded")) === "true") await fold.click();
    await expect(hourglass(page.getByTestId(`sidebar-folder-${FOLDER}`), `${FOLDER} · In attesa`), "a shut folder").toBeVisible();
    const terminal = page.locator(".row-card", { has: page.locator('[data-row-name="terminal"]') });
    await expect(hourglass(terminal, /^Server del negozio · ./), "a terminal says what it left running").toBeVisible();
    await expect(page.locator(".row-card .row-second").filter({ hasText: /^(Aspetta|In attesa)/ })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("whoever-waits.png"), clip: { x: 0, y: 0, width: 288, height: 900 } });
  } finally {
    await sidebar([]);
    await request.delete(`${E2E_BASE}/api/sidebar-folders/${folderId}`);
    await context.close();
  }
});

test("the tab of a chat that asks while it works is lit as its row, and one that waits has the hourglass", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ tabsPosition: "top", language: "it" })));
  const names = { asks: "Colori dei pulsanti", waits: "Foto delle schede", front: "Testi della vetrina" };
  const ids: Record<string, string> = {};
  for (const name of Object.values(names)) ids[name] = (await createTopic(request, name, { provider: "topics" })).id;
  try {
    const key = await sessionKeyOf(request, ids[names.asks]!);
    const pinned = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(key)}/open-questions`, { data: { class: "decision", question: "Tengo il vecchio colore?", options: [{ label: "Sì" }, { label: "No" }] } });
    expect(pinned.status(), await pinned.text()).toBe(201);
    await resetPaneStore(request, [ids[names.front]!, ids[names.asks]!, ids[names.waits]!]);
    const ws = await interceptWebSocket(page);
    await page.goto("/");
    const tab = (name: string) => page.locator('[role="tab"]').filter({ hasText: name }).first();
    await expect(tab(names.asks)).toBeVisible({ timeout: 30_000 });
    ws.send(attentionUpdated(`topic:${ids[names.asks]}`, { state: "working" }) as never);
    ws.send({ ...verdicts()[0]!, topicId: ids[names.waits] } as never);
    await expect(tab(names.asks)).toHaveAttribute("data-attention-fill", "needs-you", { timeout: 15_000 });
    expect(await ground(tab(names.asks))).toBe(AMBER);
    await expect(tab(names.asks).getByTestId("questions-chip")).toBeVisible();
    await expect(tab(names.waits)).not.toHaveAttribute("data-attention-fill", /./);
    await expect(tab(names.waits).getByTestId("pane-tab-stands-by")).toBeVisible();
    await page.screenshot({ path: info.outputPath("tabs.png"), clip: { x: 0, y: 0, width: 1440, height: 120 } });
  } finally {
    for (const id of Object.values(ids)) await deleteTopic(request, id).catch(() => {});
    await resetPaneStore(request, []).catch(() => {});
  }
});
