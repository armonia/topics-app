/**
 * THE QUESTIONS OF A CHAT ARE COUNTED ON ITS ROW (23/12, "shown on the card
 * like the number of agents and cards"): the same chip, first of the three,
 * with the number of the deck above the composer. A closed project says the
 * sum, and the tab, the Agents page and the board's card draw the same one.
 *
 * Real pieces: the questions go through the server's route and come back on
 * its socket; only the state of a stopped agent is staged, with its message.
 *
 * @covers OPENQ-11
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, seedPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { attentionUpdated, expectAttention, markSeenNow, recordAttentionFrames, sessionKeyOf, stageAttention } from "./helpers/attention";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { AA_GRAFICA, AA_TESTO, drawnContrast, paintedContrast } from "./helpers/contrast";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { waitForLayoutSettled } from "./helpers/layout";
import { openSocket } from "./helpers/node-websocket";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE, E2E_WS_BASE } from "./helpers/test-server";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { videoAt } from "./video-evidence";

hermetic(test);
const DESKTOP = { width: 1440, height: 900 };
const SIDE_TABS = { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] };
test.use({ viewport: DESKTOP, storageState: SIDE_TABS, video: videoAt("on", DESKTOP) });
test.describe.configure({ timeout: 120_000 });

const SHOTS = process.env.QUESTIONS_BADGE_SHOTS;
const PROJECT = "sito-armonia";
const [STOPPED, PINNED, QUIET, AGENT] = ["Prezzi in pagina", "Rifinire la landing", "Form contatti", "Punto del mattino"] as const;
const NESTED = "Controllo dei link";
const IN_KID = "Testi della vetrina";
const QUESTIONS = ["Tengo il vecchio logo?", "Quale foto in apertura?"];
const BLOCKING = "Mostro i prezzi con o senza IVA?";

const chat: Record<string, { id: string; key: string }> = {};
let dir = "";
let card: [string, string] | null = null;

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });
const chip = (scope: Locator) => scope.getByTestId("questions-chip");
const count = (scope: Locator) => chip(scope).locator("[data-count]");

/** Every question the column counts, wherever: each one once, so this is how many are open. */
const inColumn = (page: Page) => page.getByRole("tree").first().locator('[data-testid="questions-chip"] [data-count]').evaluateAll((all) => all.reduce((n, el) => n + Number(el.textContent), 0));

async function pin(request: APIRequestContext, name: string, question: string): Promise<string> {
  const res = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(chat[name]!.key)}/open-questions`, {
    data: { class: "decision", question, options: [{ label: "Sì" }, { label: "No" }] },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { question: { id: string } }).question.id;
}

async function clearQuestions(request: APIRequestContext): Promise<void> {
  for (const { key } of Object.values(chat)) {
    const url = `${E2E_BASE}/api/sessions/${encodeURIComponent(key)}/open-questions`;
    const { questions } = (await (await request.get(url)).json()) as { questions: { id: string }[] };
    for (const q of questions) await request.delete(`${url}/${q.id}`);
  }
}

async function seedTabs(request: APIRequestContext, names: readonly string[]) {
  await resetPaneStore(request, []);
  await seedProjectPane(request, dir);
  await seedProjectInnerChats(request, dir, names.map((n) => chat[n]!.id));
}

/** The app with the project open in the sidebar, the rows of these chats drawn. */
/**
 * The app unfolds the project of an open pane by itself, one frame after drawing it: a press meant to
 * unfold can land after that and fold it, and a project read as folded can open a moment later.
 */
async function unfold(chevron: Locator): Promise<void> {
  await expect(async () => {
    if ((await chevron.getAttribute("aria-expanded")) !== "true") await chevron.click();
    await expect(chevron).toHaveAttribute("aria-expanded", "true", { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

async function openSidebar(page: Page, request: APIRequestContext, names: readonly string[] = [PINNED, STOPPED, QUIET]) {
  await seedTabs(request, names);
  const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
  await goToApp(page);
  const chevron = page.getByTestId(`project-chevron-${PROJECT}`);
  await expect(chevron).toBeVisible({ timeout: 20_000 });
  await unfold(chevron);
  for (const name of names) await expect(row(page, name)).toBeVisible();
  return ws;
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.mouse.move(page.viewportSize()!.width - 5, page.viewportSize()!.height - 5);
  await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

const box = (l: Locator) => l.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const n = el.querySelector("[data-row-name]")!.getBoundingClientRect();
  return { height: r.height, top: r.top, name: n.left };
});

/** How many letters of the row's name are read, the ellipsis taken off; all of them when it is whole. */
const lettersRead = (l: Locator) => l.locator("[data-row-name]").first().evaluate((el) => {
  // On a copy that nothing cuts: WebKit stops the rects of a cut text at its ellipsis, and 11 letters read as 18.
  const whole = el.cloneNode(true) as HTMLElement;
  whole.style.cssText = "position:fixed;left:0;top:0;width:max-content;max-width:none;overflow:visible;visibility:hidden";
  el.parentElement!.append(whole);
  const text = whole.firstChild as Text;
  const upTo = (n: number) => { const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, n); return range.getBoundingClientRect().width; };
  const room = el.getBoundingClientRect().width;
  const ellipsis = parseFloat(getComputedStyle(el).fontSize);
  let n = text.length;
  if (upTo(n) > room + 0.5) while (n > 0 && upTo(n) > room - ellipsis) n -= 1;
  whole.remove();
  return n;
});

/** The air above and below the two lines of a row: negative = its edge cuts them. */
const linesInside = (l: Locator) => l.evaluate((el) => {
  const row = el.getBoundingClientRect();
  const parts = [...el.querySelector("[data-row-name]")!.parentElement!.children].map((c) => c.getBoundingClientRect());
  return { above: Math.min(...parts.map((r) => r.top)) - row.top, below: row.bottom - Math.max(...parts.map((r) => r.bottom)) };
});

/**
 * A card in review wakes the chat that opened it, about 1.5 s later: a real turn, whose end is a real
 * «finished» that took the place of the state staged by the first test after this setup.
 */
async function cardNewsRead(topicId: string): Promise<void> {
  const frames = recordAttentionFrames();
  const ws = openSocket(`${E2E_WS_BASE}/ws`);
  ws.addEventListener("message", (e) => { if (typeof e.data === "string") frames.feed(e.data); });
  try {
    await expectAttention(frames, `topic:${topicId}`, { state: "finished" }, "the chat never read the news of its card");
  } finally {
    ws.close();
  }
}

test.beforeAll(async ({ request }) => {
  const root = canonicalTmpDir("e2e-questions-badge");
  dir = join(root, PROJECT);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PROJECT }));
  for (const name of [QUIET, STOPPED, PINNED]) {
    const { id } = await createTopic(request, name, { projectPath: dir, provider: "claude-code" });
    chat[name] = { id, key: await sessionKeyOf(request, id) };
  }
  // A sub-agent and a card, so the three chips stand side by side.
  const child = await createTopic(request, NESTED, { projectPath: dir, provider: "claude-code" });
  chat[NESTED] = { id: child.id, key: await sessionKeyOf(request, child.id) };
  const moved = await request.post(`${E2E_BASE}/api/topics/${child.id}/move`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { parent: chat[PINNED]!.id } });
  expect(moved.ok(), await moved.text()).toBe(true);
  // The session of an always-on agent, the row of the Agents page: its folder is `.topics/agents/<id>`.
  const agentDir = join(root, ".topics", "agents", "jarvis");
  mkdirSync(agentDir, { recursive: true });
  const agent = await createTopic(request, AGENT, { projectPath: agentDir, provider: "claude-code" });
  chat[AGENT] = { id: agent.id, key: await sessionKeyOf(request, agent.id) };
  const board = boardIdForPath(dir);
  const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: "Rivedere la testata", status: "review", originTopicId: chat[PINNED]!.id } });
  expect(res.status(), await res.text()).toBe(201);
  card = [board, ((await res.json()) as { id: string }).id];
  await request.post(`${E2E_BASE}/api/test/tasks/${card[1]}/bind-topic`, { data: { topicId: chat[STOPPED]!.id } });
  await cardNewsRead(chat[PINNED]!.id);
  const options = [{ label: "Con IVA" }, { label: "Senza IVA" }];
  await seedMessage(request, { sessionKey: chat[STOPPED]!.key, role: "user", content: "Sistema la pagina dei prezzi" });
  await seedMessage(request, {
    sessionKey: chat[STOPPED]!.key, role: "assistant", content: "Mi serve una scelta:",
    toolCalls: [{
      id: "badge-ask", name: "mcp__topics__ask_user_question", args: { questions: [{ class: "decision", question: BLOCKING, header: "IVA", options }] },
      status: "waiting_for_input", startedAt: Date.now() - 4_000,
      userInputSchema: { kind: "questions", questions: [{ class: "decision", question: BLOCKING, header: "IVA", options, multiSelect: false }] },
    }],
  });
});

test.beforeEach(async ({ request }) => {
  await clearQuestions(request);
  // Read already: an unread fill would hide the chip's own ink in the pictures.
  await markSeenNow(request, Object.values(chat).map((c) => `topic:${c.id}`));
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []).catch(() => {});
  if (card) await deleteTask(request, ...card).catch(() => {});
  for (const { id } of Object.values(chat)) await deleteTopic(request, id).catch(() => {});
  if (dir) removeTmpDir(join(dir, ".."));
});

test("the row counts its questions first, without moving, and the answer takes the chip away in every window", async ({ page, request, context }) => {
  await openSidebar(page, request);
  const asking = row(page, PINNED);
  await expect(chip(asking)).toHaveCount(0);
  const before = await box(asking);

  for (const q of QUESTIONS) await pin(request, PINNED, q);
  await expect(count(asking)).toHaveText("2");
  await expect(count(asking)).toHaveAttribute("data-signal", "open");
  expect(await box(asking)).toEqual(before);
  // First of the row, same height, same line; its children in one chip, with their numbers in its label.
  await expect(asking.getByTestId("subagents-chip")).toBeHidden();
  await expect(asking.getByTestId("chat-children-chip")).toHaveAttribute("data-tip", /1 sotto-agente.*1 card/);
  const chips = await asking.evaluate((el) => ["questions-chip", "chat-children-chip"].map((id) => {
    const r = el.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, height: r.height };
  }));
  expect(new Set(chips.map((c) => c.height)).size).toBe(1);
  expect(new Set(chips.map((c) => c.top)).size).toBe(1);
  expect(chips[0]!.right).toBeLessThan(chips[1]!.left);
  // The name reads, and no letter of it is cut by the edge of the row.
  expect(await lettersRead(asking)).toBeGreaterThanOrEqual(12);
  const lines = await linesInside(asking);
  expect(lines.above).toBeGreaterThanOrEqual(0);
  expect(lines.below).toBeGreaterThanOrEqual(0);
  // The plain count has nothing to add on hover.
  await expect(chip(asking)).not.toHaveAttribute("data-tip");

  const other = await context.newPage();
  await openSidebar(other, request);
  await expect(count(row(other, PINNED))).toHaveText("2");

  // The press opens the chat, the deck in sight, with the same number. The
  // second window came in front: a page behind it draws no frame to click on.
  await page.bringToFront();
  await chip(asking).click();
  await expect(page.getByTestId("questions-deck")).toBeInViewport();
  await expect(page.getByTestId("questions-deck-counter")).toHaveText(/1\D+2/);

  await page.getByTestId("open-question").getByText("Sì", { exact: true }).click();
  await expect(count(asking)).toHaveText("1");
  await expect(count(row(other, PINNED))).toHaveText("1");
  await page.getByTestId("open-question").getByText("Sì", { exact: true }).click();
  await expect(chip(asking)).toHaveCount(0);
  await expect(chip(row(other, PINNED))).toHaveCount(0);
  await other.close();
});

test("a stopped agent reads apart from a pinned question, and the closed project says the sum", async ({ page, request }) => {
  const ws = await openSidebar(page, request);
  await pin(request, STOPPED, QUESTIONS[0]!);
  await pin(request, PINNED, QUESTIONS[1]!);
  await stageAttention(ws, attentionUpdated(`topic:${chat[STOPPED]!.id}`, { state: "needs-you", reason: "question", detail: BLOCKING }));
  const stopped = row(page, STOPPED);
  await expect(count(stopped)).toHaveText("2");
  await expect(count(stopped)).toHaveAttribute("data-signal", "blocking");
  await expect(chip(stopped)).toHaveAttribute("data-tip", "L'agente è fermo finché non rispondi");
  // The question is said once: the notification number does not repeat it.
  await expect(stopped.locator("[data-notification-count]")).toHaveCount(0);
  // Two shapes, not two inks.
  const glyph = (l: Locator) => chip(l).locator("svg").first().evaluate((el) => el.innerHTML);
  expect(await glyph(stopped)).not.toBe(await glyph(row(page, PINNED)));

  const toggle = page.getByTestId(`project-toggle-${PROJECT}`);
  const nameAt = () => toggle.locator("[data-row-name]").evaluate((el) => el.getBoundingClientRect().left);
  const header = page.locator(".row-card", { has: toggle });
  await expect(chip(header)).toHaveCount(0);
  const left = await nameAt();
  await page.getByTestId(`project-chevron-${PROJECT}`).click();
  // The chat in front stays in sight under the folded project, and says its own.
  await expect(row(page, PINNED)).toBeVisible();
  await expect(row(page, STOPPED)).toHaveCount(0);
  await expect(count(header)).toHaveText("2");
  await expect(count(header)).toHaveAttribute("data-signal", "blocking");
  await expect(chip(header)).toHaveAttribute("data-tip", new RegExp(STOPPED));
  expect(await inColumn(page)).toBe(3);
  expect(await nameAt()).toBe(left);
  // It leads to the chat whose agent is stopped.
  await chip(header).click();
  await expect(page.getByTestId("deck-blocking-ask")).toBeVisible();
  await expect(page.getByTestId("questions-deck-counter")).toHaveText(/1\D+2/);
});

test("a question of a chat with no row stays in sight on the open project", async ({ page, request }) => {
  await openSidebar(page, request, [QUIET]);
  await expect(row(page, PINNED)).toHaveCount(0);
  await pin(request, PINNED, QUESTIONS[0]!);
  const header = page.locator(".row-card", { has: page.getByTestId(`project-toggle-${PROJECT}`) });
  await expect(count(header)).toHaveText("1");
  await chip(header).click();
  await expect(page.getByTestId("questions-deck")).toBeInViewport();
});

test("the tab, the Agents page and the board card draw the same chip", async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ tabsPosition: "top" })));
  await pin(request, STOPPED, QUESTIONS[0]!);
  await pin(request, AGENT, QUESTIONS[1]!);
  await seedTabs(request, [QUIET, STOPPED]);
  await goToApp(page);
  const chipBox = (scope: Locator) => chip(scope).evaluate((el) => ({ h: el.getBoundingClientRect().height, radius: getComputedStyle(el).borderRadius, svg: el.querySelector("svg")!.innerHTML }));

  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "agents" } })));
  // The sessions are on the agent's own page; the first one of Agents is «Now».
  await expect(page.getByTestId("agents-pane")).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => { window.location.hash = "#agenti/jarvis"; });
  const session = page.getByTestId("agents-pane").getByTestId("agents-session").filter({ hasText: AGENT });
  await expect(count(session)).toHaveText("1", { timeout: 15_000 });
  const inAgents = await chipBox(session);
  await shot(page, "agenti-1440");

  // The project's tab is out of sight behind Agents: it says its chats' questions.
  const tab = page.locator('[role="tab"]', { has: page.getByTestId("questions-chip") }).first();
  await expect(count(tab)).toHaveText("1");
  expect(await chipBox(tab)).toEqual(inAgents);

  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
  const boardCard = page.locator(`[data-task-card="${card![1]}"]`);
  await expect(count(boardCard)).toHaveText("1", { timeout: 20_000 });
  expect(await chipBox(boardCard)).toEqual(inAgents);
  await shot(page, "board-1440");
  await chip(boardCard).click();
  await expect(page.getByTestId("questions-deck")).toBeInViewport({ timeout: 15_000 });
});

test("a press on the board's card opens its chat, not the one the project was left on", async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ tabsPosition: "top" })));
  await pin(request, STOPPED, QUESTIONS[0]!);
  await seedTabs(request, [QUIET, STOPPED]);
  await goToApp(page);
  const quietTab = page.locator(`[data-pane-id="chat:${chat[QUIET]!.id}"]`);
  await quietTab.first().click();
  await expect(quietTab.first()).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
  const boardCard = page.locator(`[data-task-card="${card![1]}"]`);
  await expect(count(boardCard)).toHaveText("1", { timeout: 20_000 });
  // After a reload the project's window is not there yet: the press builds it, and its restore runs last.
  await page.reload();
  await expect(count(boardCard)).toHaveText("1", { timeout: 20_000 });
  await expect(quietTab).toHaveCount(0);
  await chip(boardCard).click();
  await expect(page.getByTestId("questions-deck")).toBeInViewport({ timeout: 15_000 });
});

test("a closed section says the sum", async ({ page, request }) => {
  await pin(request, PINNED, QUESTIONS[0]!);
  await pin(request, QUIET, QUESTIONS[1]!);
  await seedTabs(request, [PINNED, QUIET, STOPPED]);
  const state = (viewMode: string) => page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode, showArchived: false, expandedNodes: [], pinnedItems: [], pinnedLayout: [] } });
  await state("state");
  try {
    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    await goToApp(page);
    // The view draws its sections only once something stands apart from the rest.
    await stageAttention(ws, attentionUpdated(`topic:${chat[STOPPED]!.id}`, { state: "needs-you", reason: "question", detail: BLOCKING }));
    const header = page.getByTestId("sidebar-state-section-rest").locator("[data-sidebar-flip]", { has: page.locator('button[aria-label^="sezione"]') }).first();
    await expect(header).toBeVisible({ timeout: 20_000 });
    await expect(chip(header)).toHaveCount(0);
    await header.locator('button[aria-label^="sezione"]').click();
    // Two chats with a question each; the stopped one is in the section above.
    await expect(count(header)).toHaveText("2");
    await shot(page, "sezione-chiusa-1440");
  } finally {
    await state("timeline");
  }
});

test("a pinned tile and a closed group say the questions of what they hold", async ({ page, request }) => {
  await pin(request, PINNED, QUESTIONS[0]!);
  await pin(request, STOPPED, QUESTIONS[1]!);
  const group = "space:sito";
  await seedPaneStore(request, () => {
    const pane = `project:${encodeURIComponent(dir)}`;
    return {
      panes: { [pane]: { id: pane, type: "project", projectPath: dir, title: PROJECT, openedAt: Date.now(), spaceId: group } },
      groups: { "group:default": { id: "group:default", paneIds: [pane], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {}, groupOrder: ["group:default"], closedStack: [],
      spaces: { [group]: { id: group, name: "Sito", order: 1, updatedAt: Date.now() } },
    };
  });
  await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: [chat[PINNED]!.id], pinnedLayout: [] } });
  try {
    await goToApp(page);
    const tile = page.getByTestId("pinned-tile").filter({ hasText: PINNED });
    await expect(count(tile)).toHaveText("1", { timeout: 20_000 });
    const card = page.locator(`[role="tab"][data-space-id="${group}"]`);
    await expect(chip(card)).toHaveCount(0);
    await card.locator("button[aria-expanded]").click();
    // The pinned chat has its tile: the group speaks for the other one only.
    await expect(count(card)).toHaveText("1");
    expect(await inColumn(page)).toBe(2);
    await shot(page, "fissata-e-gruppo-1440");
    await tile.click();
    await expect(page.getByTestId("questions-deck")).toBeInViewport();
  } finally {
    await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: [], pinnedLayout: [] } });
  }
});

test("pinned tiles down to their icon still say which chat asks", async ({ page, request }) => {
  await pin(request, PINNED, QUESTIONS[0]!);
  const extra = [await createTopic(request, "Foto di copertina", { projectPath: dir }), await createTopic(request, "Mappa del sito", { projectPath: dir })];
  const ids = [...[PINNED, STOPPED, QUIET].map((n) => chat[n]!.id), ...extra.map((t) => t.id)];
  await resetPaneStore(request, []);
  const pinned = (pinnedItems: string[]) => page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems, pinnedLayout: pinnedItems.length ? [{ keys: pinnedItems, widths: pinnedItems.map(() => 1 / pinnedItems.length) }] : [] } });
  await pinned(ids);
  try {
    await goToApp(page);
    const tiles = page.getByTestId("pinned-tile");
    await expect(tiles).toHaveCount(ids.length, { timeout: 20_000 });
    for (const w of await tiles.evaluateAll((all) => all.map((el) => el.getBoundingClientRect().width))) expect(w).toBeLessThan(76);
    const asking = page.locator(`[data-pinned-tile="${ids[0]}"]`);
    await expect(chip(asking)).toBeHidden();
    // The question stops nobody, so no fill says it in its place.
    await expect(asking).not.toHaveClass(/animate-awaiting/);
    const sign = asking.getByRole("img", { name: /^1 domanda$/ });
    await expect(sign).toBeVisible();
    await expect(page.getByTestId("questions-sign").filter({ visible: true })).toHaveCount(1);
    const [s, t] = [(await sign.boundingBox())!, (await asking.boundingBox())!];
    expect(s.x).toBeGreaterThanOrEqual(t.x);
    expect(s.x + s.width).toBeLessThanOrEqual(t.x + t.width);
    expect(s.y + s.height).toBeLessThanOrEqual(t.y + t.height);
    expect(await drawnContrast(sign)).toBeGreaterThanOrEqual(AA_GRAFICA);
    await shot(page, "quadratini-1440");
  } finally {
    await pinned([]);
    for (const t of extra) await deleteTopic(request, t.id).catch(() => {});
  }
});

test("a chat folded away under its mother asks from the mother's row, and from its own once unrolled", async ({ page, request }) => {
  await pin(request, NESTED, QUESTIONS[0]!);
  await openSidebar(page, request);
  const mother = row(page, PINNED);
  await expect(count(mother)).toHaveText("1");
  await expect(chip(mother)).toHaveAttribute("data-tip", NESTED);
  expect(await inColumn(page)).toBe(1);
  await shot(page, "annidata-chiusa-1440");
  await mother.getByTestId("subagents-chip").or(mother.getByTestId("chat-children-chip")).filter({ visible: true }).first().click();
  await expect(count(row(page, NESTED))).toHaveText("1");
  await expect(chip(mother)).toHaveCount(0);
  await shot(page, "annidata-aperta-1440");
});

// A merged project with a folder of its own is a row inside the parent's (TOPIC-FOLDER-01): the count walks down with it.
test("a merged project's question is on the parent's row while it is folded", async ({ page, request }) => {
  const kidDir = join(dir, "..", "vetrina");
  mkdirSync(kidDir, { recursive: true });
  writeFileSync(join(kidDir, "package.json"), JSON.stringify({ name: "vetrina" }));
  const register = async (name: string, path: string) => {
    const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${Date.now()}`, path } });
    expect(res.ok(), await res.text()).toBe(true);
    return ((await res.json()) as { id: string }).id;
  };
  const [parentId, kidId] = [await register(PROJECT, dir), await register("vetrina", kidDir)];
  const merge = await request.patch(`${E2E_BASE}/api/projects/${kidId}`, { data: { parentId, mergeMode: "accorpa" } });
  expect(merge.ok(), await merge.text()).toBe(true);
  const { id } = await createTopic(request, IN_KID, { projectPath: kidDir, provider: "claude-code" });
  chat[IN_KID] = { id, key: await sessionKeyOf(request, id) };
  await pin(request, IN_KID, QUESTIONS[0]!);
  await seedTabs(request, [QUIET]);
  await seedProjectPane(request, kidDir);
  await seedProjectInnerChats(request, kidDir, [id]);
  const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
  await goToApp(page);
  const header = page.locator(".row-card", { has: page.getByTestId(`project-toggle-${PROJECT}`) });
  const chevron = page.getByTestId(`project-chevron-${PROJECT}`);
  await expect(chevron).toBeVisible({ timeout: 20_000 });
  const kid = page.locator('[data-folder-member="vetrina"] .row-card', { has: page.getByTestId("project-toggle-vetrina") });
  const kidChevron = page.getByTestId("project-chevron-vetrina");
  await unfold(chevron);
  await chevron.click();
  await expect(page.getByTestId("project-toggle-vetrina")).toHaveCount(0);
  await expect(row(page, IN_KID)).toHaveCount(0);
  await expect(count(header)).toHaveText("1");
  expect(await inColumn(page)).toBe(1);
  await shot(page, "accorpato-chiuso-1440");
  await chevron.click();
  await expect(kid).toBeVisible();
  await expect(chip(header)).toHaveCount(0);
  await unfold(kidChevron);
  await kidChevron.click();
  await expect(row(page, IN_KID)).toHaveCount(0);
  await expect(count(kid)).toHaveText("1");
  expect(await inColumn(page)).toBe(1);
  await kidChevron.click();
  await expect(count(row(page, IN_KID))).toHaveText("1");
  await expect(chip(kid)).toHaveCount(0);
  await expect(chip(header)).toHaveCount(0);
  expect(await inColumn(page)).toBe(1);
  await shot(page, "accorpato-aperto-1440");
  await chevron.click();
  // A question that stops the agent lights its chat too: the folder's number does not say again what its chip counts.
  const news = () => header.locator(".row-tail [data-notification-count]").allTextContents();
  const before = await news();
  await stageAttention(ws, attentionUpdated(`topic:${id}`, { state: "needs-you", reason: "question", detail: BLOCKING }));
  await expect(count(header)).toHaveText("2");
  await shot(page, "accorpato-fermo-1440");
  expect(await news()).toEqual(before);
  await chip(header).click();
  await expect(page.getByTestId("questions-deck")).toBeInViewport({ timeout: 15_000 });
});

test("the chips read on the dark theme", async ({ page, request }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await pin(request, PINNED, QUESTIONS[0]!);
  const ws = await openSidebar(page, request);
  await stageAttention(ws, attentionUpdated(`topic:${chat[STOPPED]!.id}`, { state: "needs-you", reason: "question", detail: BLOCKING }));
  await expect(page.locator("html")).toHaveClass(/(^|\s)dark(\s|$)/);
  await expect(count(row(page, STOPPED))).toHaveText("1");
  await shot(page, "riga-scura-1440");
});

for (const theme of ["light", "dark"] as const) for (const [width, height] of [[375, 812], [1440, 900]] as const) {
  test(`every chip of a lit row reads on its fill, ${theme} at ${width}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: theme });
    await pin(request, PINNED, QUESTIONS[0]!);
    // Another chat in front: the one on screen is marked seen, and its fill goes out.
    const ws = await openSidebar(page, request, [QUIET, PINNED, STOPPED]);
    const header = page.locator(".row-card", { has: page.getByTestId(`project-toggle-${PROJECT}`) });
    const weak: string[] = [];
    for (const [fill, state] of [["amber", { state: "needs-you", reason: "question", detail: BLOCKING }], ["blue", { state: "finished", unread: 1 }], ["red", { state: "finished", outcome: "error", unread: 1 }]] as const) {
      const light = () => stageAttention(ws, attentionUpdated(`topic:${chat[PINNED]!.id}`, state));
      for (const scope of [row(page, PINNED), header]) {
        await light();
        await expect(scope).toHaveAttribute("data-attention-fill", fill === "amber" ? "needs-you" : fill === "blue" ? "done" : "error");
        const figures = scope.locator("[data-count]").filter({ visible: true });
        expect(await figures.count(), `${fill}: a chip to measure`).toBeGreaterThan(0);
        for (const figure of await figures.all()) {
          const box = figure.locator("xpath=..");
          // The ink crosses over from the fill before: read it once it has landed.
          await expect.poll(() => box.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition).length)).toBe(0);
          const glyph = box.locator("svg").first();
          const read = { number: await paintedContrast(figure), glyph: await paintedContrast(glyph), drawnNumber: await drawnContrast(figure), drawnGlyph: await drawnContrast(glyph) };
          const line = `${fill} ${await box.getAttribute("data-testid")}: ${Object.entries(read).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(", ")}`;
          if (read.number < AA_TESTO || read.glyph < AA_GRAFICA || read.drawnNumber < AA_TESTO || read.drawnGlyph < AA_GRAFICA) weak.push(line);
        }
      }
      await light();
      // Lit, the name is bold and shares the line with the number of news too.
      if (fill !== "amber") await expect(row(page, PINNED).locator("[data-notification-count]")).toBeVisible();
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      const letters = await lettersRead(row(page, PINNED));
      if (letters < 12) weak.push(`${fill}: ${letters} letters of the name`);
      await shot(page, `tinta-${fill}-${theme}-${width}`);
    }
    expect(weak).toEqual([]);
  });
}

for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
  test(`twelve questions read whole at ${width}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height });
    const ws = await openSidebar(page, request);
    for (let i = 0; i < 12; i++) await pin(request, PINNED, `${QUESTIONS[i % 2]} (${i + 1})`);
    await stageAttention(ws, attentionUpdated(`topic:${chat[STOPPED]!.id}`, { state: "needs-you", reason: "question", detail: BLOCKING }));
    const asking = row(page, PINNED);
    await expect(count(asking)).toHaveText("12");
    const fits = await asking.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const c = el.querySelector('[data-testid="questions-chip"]')!;
      return { inside: c.getBoundingClientRect().right <= r.right, whole: c.scrollWidth <= c.clientWidth };
    });
    expect(fits.inside).toBe(true);
    expect(fits.whole).toBe(true);
    expect(await lettersRead(asking)).toBeGreaterThanOrEqual(12);
    await shot(page, `riga-${width}`);
    await page.getByTestId(`project-chevron-${PROJECT}`).click();
    const project = page.locator(".row-card", { has: page.getByTestId(`project-toggle-${PROJECT}`) });
    await expect(count(project)).toHaveText("1");
    expect(await inColumn(page)).toBe(13);
    expect(await lettersRead(project)).toBe(PROJECT.length);
    await shot(page, `progetto-chiuso-${width}`);
  });
}

test("the phone's «Chat ferme» counts the pinned question its row shows, once, and takes you there", async ({ browser, request }) => {
  await pin(request, PINNED, QUESTIONS[0]!);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    const ws = await openSidebar(page, request);
    await expect(count(row(page, PINNED))).toHaveText("1");
    const door = page.getByTestId("mobile-chrome-waiting");
    await expect(door.locator("[data-notification-count]")).toHaveAttribute("data-notification-count", "1");
    await expect(door).toHaveAccessibleName("Chat ferme ad aspettarti: 1");
    // The same chat stopped on a question too: one chat, still one.
    await stageAttention(ws, attentionUpdated(`topic:${chat[PINNED]!.id}`, { state: "needs-you", reason: "question", detail: BLOCKING }));
    await expect(count(row(page, PINNED))).toHaveText("2");
    await expect(door).toHaveAccessibleName("Chat ferme ad aspettarti: 1");
    await door.click();
    await expect(page.getByTestId("questions-deck")).toBeVisible({ timeout: 15_000 });
  } finally {
    await context.close();
  }
});
