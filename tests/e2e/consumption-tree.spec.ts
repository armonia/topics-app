/**
 * USAGE-38: the consumption tree in the Processes view, over readings that change.
 *
 * The answer of the server is scripted here, because what is proved is what the
 * page does BETWEEN two readings: under the pointer the figures move and the
 * rows do not, then the heaviest goes to the top. The real answer, from real
 * processes, is in `session-consumption.spec.ts` and `hub-processi.spec.ts`.
 *
 * Mutation: with `keepSlot` (lib/consumptionTree.ts) sorting as `sortSlot` does,
 * «the rows stand still» is red.
 *
 * @covers USAGE-38
 * @covers USAGE-43
 */
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ConsumptionNode, ConsumptionNodeKind } from "../../shared/consumption-tree";
import { openTopic } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { videoAt } from "./video-evidence";

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 }, locale: "it-IT", video: videoAt("on", { width: 1440, height: 900 }) });

const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");

type Extra = Partial<Omit<ConsumptionNode, "id" | "kind" | "title" | "cpuPct">>;
const node = (id: string, kind: ConsumptionNodeKind, title: string | null, cpuPct: number | null, extra: Extra = {}): ConsumptionNode => ({
  id, kind, title, cpuPct, memMB: cpuPct === null ? null : 120, startedAt: null, state: null, reason: null, quotaPct: null, elsewhere: null, count: null, open: null, children: [], ...extra,
});
const total = (nodes: ConsumptionNode[]) => nodes.reduce((sum, n) => sum + (n.elsewhere ? 0 : n.cpuPct ?? 0), 0);

/** The machine with the given CPU for its three chats; everything above them is their sum. */
function machine(calendar: number, notices: number, search: number): ConsumptionNode {
  const minutesAgo = (n: number) => Date.now() - n * 60_000;
  const working = (id: string, title: string, cpu: number, extra: Extra = {}) =>
    node(id, "chat", title, cpu, { state: "working", startedAt: minutesAgo(12), open: { topicId: `t-${id}`, sessionKey: `topic:${id}` }, children: [node(`cmd:${id}`, "command", "bun test", cpu, { startedAt: minutesAgo(3) })], ...extra });
  const web = [
    working("calendar", "Sincronizzare il calendario", calendar, { quotaPct: 2.4 }), working("notices", "Migrare le notifiche", notices), working("search", "Indice di ricerca", search),
    node("asks", "card", "Scegliere il fornitore delle mappe", 0, { state: "waiting", open: { cardId: "k1", boardId: "b1" } }),
    node("line", "chat", "Prove della fatturazione", 0, { state: "queued", reason: { code: "check-slot", position: 2 } }),
    node("i1", "chat", "Note di rilascio", 0.1, { state: "idle" }), node("i2", "chat", "Domande aperte", 0, { state: "idle" }),
    node("line-node", "card", "Aggiornare le dipendenze", null, { state: "queued", reason: { code: "node", position: 1 }, open: { cardId: "k3", boardId: "b1" } }),
    node("detached:web", "detached", null, 2, { state: "working", startedAt: minutesAgo(19), children: [node("cmd:left", "command", "bun run scenes", 2, { memMB: 0, state: "working" })] }),
    node("k2", "card", "Suite sul nodo", null, { state: "working", elsewhere: "cloud" }),
  ];
  const service = [node("server", "process", "bun", 3), node("service:ended", "ended", null, 9)];
  const topics = [node("project:web", "project", "acme-web", total(web), { children: web }), node("service", "service", null, total(service), { children: service }),
    node("automations", "automations", null, 1.5, { state: "working", children: [node("automation:hook", "command", "hook Stop", 1.5)] })];
  const parts = [node("topics", "topics", null, total(topics), { children: topics }), node("other", "other", null, 14, { children: [node("program:b", "program", "Browser", 14)] }), node("unattributed", "unattributed", null, 11)];
  return node("machine", "machine", null, total(parts), { memMB: 24_000, children: parts });
}

interface Feed { root: ConsumptionNode; reads: number }
async function open(page: Page, feed: Feed): Promise<void> {
  await page.route("**/api/usage/consumption/tree*", (route) => {
    feed.reads += 1;
    // The raw counters went past the total, and the server has already brought the rows back: nothing is left to say.
    return route.fulfill({ json: { at: Date.now(), windowS: 4, root: feed.root, overPct: 7.5 } });
  });
  await page.goto("/");
  // The menu lists the view only beside a hub, and this one needs none: the palette's own event opens it.
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "processes" } })));
    await expect(page.getByTestId("consumption-row").first()).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 25_000 });
}
const titles = (page: Page) => page.getByTestId("consumption-title").allTextContents();
const row = (page: Page, id: string) => page.locator(`[data-row="${id}"]`);
async function nextReading(feed: Feed, root: ConsumptionNode): Promise<void> {
  feed.root = root;
  const from = feed.reads;
  await expect.poll(() => feed.reads, { timeout: 15_000 }).toBeGreaterThan(from);
}

/** The weight report: `acme-web` in its norm unless a case says otherwise, so the other cases see no flag. */
async function weigh(page: Page, status: "normal" | "learning" | "over"): Promise<void> {
  const over = status === "over" ? [{ cause: "mem", value: 1638, basis: "usual", reference: 410 }] : [];
  await page.route("**/api/usage/project-weight", (route) => route.fulfill({ json: { projects: [{ project: "acme-web", status, over }] } }));
}

test.beforeEach(async ({ page, request }) => { await resetPaneStore(request, []); await weigh(page, "normal"); });

test("the rows stand still under the pointer while their figures move, then the heaviest goes up", async ({ page }) => {
  const feed: Feed = { root: machine(12, 6, 3), reads: 0 };
  await open(page, feed);
  const before = await titles(page);
  expect(before.indexOf("Sincronizzare il calendario")).toBeLessThan(before.indexOf("Indice di ricerca"));
  await row(page, "notices").hover();
  await expect(page.getByTestId("consumption-held")).toHaveText("Ordine fermo mentre leggi");
  const at = (await row(page, "search").boundingBox())!.y;
  await nextReading(feed, machine(1, 6, 30));
  await expect(row(page, "search").getByTestId("consumption-cpu")).toHaveText("30,0%");
  expect(await titles(page)).toEqual(before);
  expect((await row(page, "search").boundingBox())!.y).toBe(at);
  await page.mouse.move(5, 5);
  await expect(page.getByTestId("consumption-held")).toHaveCount(0);
  const after = await titles(page);
  expect(after.indexOf("Indice di ricerca")).toBeLessThan(after.indexOf("Migrare le notifiche"));
  expect(after.indexOf("Migrare le notifiche")).toBeLessThan(after.indexOf("Sincronizzare il calendario"));
});

test("every row says what it is, and what nobody can claim is written", async ({ page }) => {
  await open(page, { root: machine(12, 6, 3), reads: 0 });
  await expect(row(page, "asks").getByTestId("consumption-state")).toHaveText("Aspetta te");
  await expect(row(page, "line").getByTestId("consumption-state")).toHaveText("In fila, posto 2");
  await expect(row(page, "project:web:light").getByTestId("consumption-title")).toHaveText("Altre chat e card: 2");
  await expect(row(page, "service:ended").getByTestId("consumption-title")).toHaveText("Comandi già finiti, chat non nota");
  await expect(row(page, "unattributed").getByTestId("consumption-title")).toHaveText("Non attribuito");
  await expect(row(page, "far").getByTestId("consumption-title")).toHaveText("Lavoro altrove: 1");
  await expect(row(page, "far").getByTestId("consumption-cpu")).toHaveText("");
  await expect(row(page, "calendar").getByTestId("consumption-quota")).toHaveText("2,4%");
  // What weighs is read first: from 5 points of the machine the figure is bold.
  await expect(row(page, "notices").getByTestId("consumption-cpu")).toHaveCSS("font-weight", "600");
  await expect(row(page, "search").getByTestId("consumption-cpu")).toHaveCSS("font-weight", "400");
  await expect(page.getByTestId("consumption-tree")).not.toContainText("$");
  await expect(row(page, "line-node").getByTestId("consumption-state")).toHaveText("In fila per il nodo");
  await expect(row(page, "project:web").getByTestId("consumption-state")).toHaveText("");
  await expect(row(page, "automations").getByTestId("consumption-title")).toHaveText("Automazioni");
  await expect(row(page, "automations").getByTestId("consumption-state")).toHaveText("Lavora");
  await expect(row(page, "detached:web").getByTestId("consumption-title")).toHaveText("Lavori lasciati accesi");
  await expect(row(page, "detached:web").getByTestId("consumption-state")).toHaveText("Senza una chat");
  await expect(row(page, "detached:web").getByTestId("consumption-time")).toHaveText("19 min");
  await row(page, "detached:web").click();
  await expect(row(page, "cmd:left").getByTestId("consumption-memory")).toHaveText("");
  await expect(row(page, "detached:web").getByTestId("session-stop")).toHaveCount(0);
  await expect(page.getByTestId("consumption-tree")).not.toContainText("superano");
  await expect(page.getByTestId("consumption-memory-over")).toHaveCount(0);
});

test("Stop asks first, names the card, and a refusal is said", async ({ page }) => {
  const stops: string[] = [];
  await page.route("**/tasks/k1/stop", (route) => { stops.push(route.request().method()); return route.fulfill({ status: 409, json: { error: "no live agent" } }); });
  await open(page, { root: machine(12, 6, 3), reads: 0 });
  await row(page, "asks").hover();
  await row(page, "asks").getByTestId("session-stop").click();
  await expect(page.getByTestId("session-stop-confirm")).toContainText("Fermare «Scegliere il fornitore delle mappe»?");
  await page.getByTestId("session-stop-confirm-cancel").click();
  await expect(page.getByTestId("session-stop-confirm")).toHaveCount(0);
  expect(stops).toEqual([]);
  // The focus goes back to the row it was asked on, and with the pointer away the row shows its state again.
  await expect(row(page, "asks")).toBeFocused();
  await page.mouse.move(5, 5);
  await expect(row(page, "asks").getByTestId("consumption-state")).toHaveCSS("opacity", "1");
  await expect(row(page, "asks").getByTestId("session-stop")).toBeHidden();
  await row(page, "asks").hover();
  await row(page, "asks").getByTestId("session-stop").click();
  await page.getByTestId("session-stop-confirm-yes").click();
  await expect(page.getByTestId("session-stop-failed")).toContainText("Non si è fermata");
  expect(stops).toEqual(["POST"]);
});

test("the right click gives a row its own verbs, and its Stop asks first too", async ({ page }) => {
  await open(page, { root: machine(12, 6, 3), reads: 0 });
  const menu = page.getByTestId("consumption-row-menu");
  await row(page, "asks").click({ button: "right" });
  await expect(menu.getByTestId("consumption-row-menu-copy-name")).toBeVisible();
  await menu.getByTestId("consumption-row-menu-stop").click();
  await expect(page.getByTestId("session-stop-confirm")).toBeVisible();
  await page.getByTestId("session-stop-confirm-cancel").click();
  // A process is nobody's to stop from here.
  await row(page, "detached:web").click({ button: "right" });
  await expect(menu.getByTestId("consumption-row-menu-copy-name")).toBeVisible();
  await expect(menu.getByTestId("consumption-row-menu-stop")).toHaveCount(0);
});

test("Open on an agent's row opens the agent's own chat", async ({ page, request }, testInfo) => {
  const parent = await createTopic(request, "Sincronizzare il calendario");
  const child = await createTopic(request, "Revisore dei testi");
  try {
    const key = (id: string) => `topic:${id.slice(0, 8)}`;
    // The list of the agents at work is what ties the server's session key to a chat of the app.
    await page.route(/\/api\/live-work(\?|$)/, (route) => route.fulfill({ json: { agents: [{
      kind: "agent", id: child.id, name: "Revisore dei testi", runtime: "topics", state: "working", preview: "", parentTopicId: parent.id, startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    }] } }));
    const root = machine(12, 6, 3);
    const chat = root.children[0].children[0].children[0];
    chat.open = { topicId: parent.id, sessionKey: key(parent.id) };
    chat.children = [node("sub:reviewer", "subagent", "Revisore dei testi", 12, { state: "working", open: { sessionKey: key(child.id) } })];
    await open(page, { root, reads: 0 });
    await row(page, "sub:reviewer").hover();
    await row(page, "sub:reviewer").getByTestId("consumption-open").click();
    const opened = (id: string) => page.locator(`[data-testid="chat-panel"][data-chat-topic-id="${id}"]`);
    await expect(opened(child.id)).toBeVisible({ timeout: 20_000 });
    await expect(opened(parent.id)).not.toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("tree-open-agent.png") });
  } finally {
    for (const t of [child, parent]) await deleteTopic(request, t.id).catch(() => {});
  }
});

test("a hint is there only for a name that is cut", async ({ page }) => {
  await open(page, { root: machine(12, 6, 3), reads: 0 });
  const [state, name] = [row(page, "calendar").getByTestId("consumption-state").locator("[data-cut-hint]"), row(page, "asks").getByTestId("consumption-title")];
  // The app's own tooltip takes the title over while the pointer is on it: either of the two would be a hint.
  const hint = (el: typeof name) => el.evaluate((e) => e.getAttribute("title") ?? e.getAttribute("data-tip"));
  await state.dispatchEvent("pointerover", { pointerType: "mouse" });
  expect(await hint(state)).toBeNull();
  await name.dispatchEvent("pointerover", { pointerType: "mouse" });
  expect(await hint(name)).toBeNull();
  await name.evaluate((e) => { e.style.width = "60px"; });
  await name.dispatchEvent("pointerover", { pointerType: "mouse" });
  expect(await hint(name)).toBe("Scegliere il fornitore delle mappe");
});

test("memory that goes past the total is said, and what nobody claims stays blank", async ({ page }) => {
  const root = machine(12, 6, 3);
  root.memMB = 200;
  await open(page, { root, reads: 0 });
  await expect(page.getByTestId("consumption-memory-over")).toContainText("Memoria: le righe superano il totale di 40 MB");
  await expect(row(page, "unattributed").getByTestId("consumption-memory")).toHaveText("");
});

test("the keys walk the tree, open and close it; no axe violation, light and dark", async ({ page }) => {
  await open(page, { root: machine(12, 6, 3), reads: 0 });
  await row(page, "machine").focus();
  await page.keyboard.press("End");
  await expect(row(page, "unattributed")).toBeFocused();
  await row(page, "calendar").focus();
  await expect(row(page, "cmd:calendar")).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(row(page, "calendar")).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowRight");
  await expect(row(page, "cmd:calendar")).toBeFocused();
  await expect(page.getByTestId("consumption-held")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(row(page, "cmd:calendar")).toHaveCount(0);
  await page.addScriptTag({ path: AXE_PATH });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const violations = await page.evaluate(async () => {
      const run = (window as unknown as { axe: { run: (scope: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } }).axe.run;
      return (await run({ include: ['[data-testid="consumption-tree"]'] })).violations.map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 160)}`);
    });
    expect(violations, colorScheme).toEqual([]);
  }
});

test("behind another tab the tree reads nothing, and reads again when it is back", async ({ page, request }) => {
  const chat = await createTopic(request, "Chat in front of the tree");
  const feed: Feed = { root: machine(12, 6, 3), reads: 0 };
  await open(page, feed);
  await openTopic(page, chat.name);
  await expect(page.getByTestId("consumption-tree")).toBeHidden();
  // Longer than two polls: a tree still polling behind the tab cannot stay at the same count.
  const reads = feed.reads;
  await expect(expect.poll(() => feed.reads, { timeout: 9_000 }).toBeGreaterThan(reads + 1)).rejects.toThrow();
  const away = feed.reads;
  await page.getByRole("main").getByText("Processi", { exact: true }).first().click();
  await expect.poll(() => feed.reads, { timeout: 15_000 }).toBeGreaterThan(away);
  await deleteTopic(request, chat.id);
});

for (const width of [375, 768, 1440, 3440]) {
  test(`${width}: nothing is cut out of the list, and on a phone the state is under the name`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, { root: machine(12, 6, 3), reads: 0 });
    await page.setViewportSize({ width, height: width < 700 ? 812 : 900 });
    const tree = page.getByTestId("consumption-tree");
    await expect(tree).toBeVisible();
    await expect.poll(() => tree.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const asks = row(page, "asks");
    await expect(asks.getByTestId("consumption-state")).toBeVisible({ visible: width >= 700 });
    await expect(asks.getByText("Aspetta te").filter({ visible: true })).toHaveCount(1);
    const calendar = row(page, "calendar");
    await expect(calendar.getByTestId("consumption-cpu")).toBeVisible();
    // The bar follows the width of the list: 40rem of it are enough.
    const listWidth = (await tree.boundingBox())!.width;
    await expect(calendar.getByTestId("consumption-bar")).toBeVisible({ visible: listWidth >= 642 });
    // Under the pointer the commands take the state's place: no number is covered, and Stop is read as a word.
    await calendar.hover();
    const stop = calendar.getByTestId("session-stop");
    await expect(stop).toBeVisible();
    await expect(stop).toHaveText("Ferma");
    const boxes = await Promise.all([calendar.getByTestId("consumption-open"), stop].map((b) => b.boundingBox()));
    for (const id of ["consumption-time", "consumption-cpu", "consumption-memory", "consumption-quota"]) {
      const number = await calendar.getByTestId(id).boundingBox();
      if (!number || number.width === 0) continue;
      for (const b of boxes) expect(b!.x + b!.width <= number.x + 0.5 || b!.x >= number.x + number.width, `${id} is covered at ${width}`).toBe(true);
    }
    await page.screenshot({ path: testInfo.outputPath(`tree-${width}-hover.png`) });
    await page.mouse.move(2, 2);
    await page.screenshot({ path: testInfo.outputPath(`tree-${width}.png`) });
  });
}

const FLAGS = [["over", "1,6 GB, di solito 0,4"], ["learning", "Sto imparando"], ["normal", ""]] as const;

for (const [status, words] of FLAGS) {
  for (const width of [1440, 375]) {
    test(`${width}: a project ${status} says «${words}» on its row`, async ({ page }, testInfo) => {
      await weigh(page, status);
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, { root: machine(12, 6, 3), reads: 0 });
      await page.setViewportSize({ width, height: width < 700 ? 812 : 900 });
      const project = row(page, "project:web");
      await expect(project.getByTestId("consumption-title")).toHaveText("acme-web");
      if (words) await expect(project.getByText(words).filter({ visible: true })).toHaveCount(1);
      else await expect(project).not.toContainText(/di solito|Sto imparando/);
      // Read whole, never cut.
      const cut = await project.locator("[data-cut-hint]").evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).length);
      expect(cut).toBe(0);
      await page.screenshot({ path: testInfo.outputPath(`weight-${status}-${width}.png`) });
    });
  }
}
