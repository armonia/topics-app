/**
 * ONE FACT, ONE SIGNAL (LAYOUT-51): a question lights its row and its tab while the
 * agent works too, with the sign of work still by the name; a chat that waits says
 * for what, neutral, with the hourglass at its head and the words of the line over
 * its field; a shut project says the most urgent of what it holds.
 *
 * @covers LAYOUT-51, CHAT-WORK-02, CHAT-CLOSE-02, ATTN-12
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { attentionUpdated, sessionKeyOf } from "./helpers/attention";
import { dropRowScene, KIDS, openRowScene, QUESTION, RECIPES, ROWS, seedRowScene, type RowScene } from "./helpers/row-scene";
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
        await expect(waits.getByTestId("row-waits")).toHaveText(WAITS);
        await expect(lead(waits)).toHaveClass(/lucide-hourglass/);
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

test("a card left to the board holds no row, and a sub-session at rest says which chat follows it", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sent = scene.cards.slice(0, 3).map(([, id]) => id);
  const waits = sent.map((id, i) => ({ key: `card:${id}`, kind: "card", label: ["Carrello: totale sempre in vista", "Carrello: togli un articolo", "Buono sconto nel carrello"][i], taskId: id }));
  const quiet = [ROWS.family, ...KIDS].map((name) => attentionUpdated(`topic:${scene.ids[name]}`, { state: "finished", lit: false }));
  const live = await openRowScene(page, request, scene, { width: 288, states: [...states(), ...quiet] });
  const say = (name: string, state: object) => live.send({ type: "close-state:updated", topicId: scene.ids[name], state: { phase: "waiting", handoff: null, waits: [], ...state } });
  const [gone, sub] = [row(page, ROWS.family), row(page, ROWS.still)];
  say(ROWS.family, { waits });
  say(ROWS.still, { waits: waits.slice(0, 1) });
  await expect(gone).toHaveAttribute("data-row-state", "waiting");
  await expect(sub.getByTestId("row-waits")).toHaveText("Aspetta: Carrello: totale sempre in vista");
  await page.screenshot({ path: info.outputPath("before.png") });

  // The chat said it can be closed after opening them; the other is a sub-agent of an open chat.
  say(ROWS.family, { phase: "undeclared", handedCards: sent });
  const followedBy = { topicId: scene.ids[ROWS.family]!, name: "Sviluppo del negozio" };
  say(ROWS.still, { waits: waits.slice(0, 1), followedBy });
  await expect(gone).toHaveAttribute("data-row-state", "still");
  await expect(gone.getByTestId("row-waits")).toHaveCount(0);
  const words = "Non aspetta te: la segue «Sviluppo del negozio»";
  await expect(sub.getByTestId("row-waits")).toHaveText(words);
  await sub.click();
  const line = page.getByTestId("chat-work-row").filter({ visible: true });
  await expect(line.getByTestId("chat-standing")).toHaveText(words, { timeout: 15_000 });
  await page.screenshot({ path: info.outputPath("after.png") });

  // What it asks the person is still said first, in amber.
  say(ROWS.still, { waits: [{ key: "question:1", kind: "question", label: "x" }, waits[0]], followedBy });
  await expect(line.getByTestId("chat-standing")).toContainText("Aspetta la tua risposta");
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
