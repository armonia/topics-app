/**
 * «Now» on a day like the real ones: a dozen automations broken, some already
 * recovered, many never switched on, questions in the chats and on the cards,
 * the main agent known by two ids. The hub's answer, the registry and the
 * health list are faked in the page; chats, cards, questions and jobs are real.
 *
 * @covers AGENTS-NOW-01
 * @covers AGENTS-NOW-02
 * @covers AGENTS-NOW-03
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, resetPaneStore } from "./helpers/api-fixtures";
import { automationHead, openAgentsPlace } from "./helpers/agents-door";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 120_000 });

const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");
const ROOT = `${canonicalTmpRoot()}/e2e-agents-now-${Date.now().toString(36)}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ASKED = "Pubblico i prezzi nuovi stasera?";
const CARD_ASKS = "Quale dei due loghi uso?";

type Runs = Array<{ at: number; outcome: "ok" | "error" }>;
const runs = (outcomes: string, every = DAY): Runs => [...outcomes].map((c, i) => ({ at: Date.now() - (i + 1) * every, outcome: c === "e" ? "error" : "ok" }));

/** A card as the hub writes it. */
function card(key: string, title: string, level: "te" | "rotto" | "va", history: Runs, over: object = {}) {
  const last = history[0] ?? null;
  return {
    key, provider: key.split(":")[0] === "gh" ? "github" : key.split(":")[0], title, kind: "automazione", cosa: "", when: "ogni giorno alle 4:55", next: null, level, reason: null, // allow-italian: the hub's wire value
    since: history.find((r) => r.outcome === "error")?.at ?? null, last: { at: last?.at ?? null, outcome: last?.outcome ?? null, delivered: null, error: null }, history, day: history.map((r) => [r.at, r.outcome]),
    purpose: {}, runsToday: 0, feedback: { vote: null, changedSinceVote: false, mute: null, open: 0, notes: [] }, fp: "f", sources: [], tech: { exit: 1, command: "bun scripts/disk-check.ts", schedule: null }, ...over,
  };
}

function hubModel() {
  const broken = [
    card("gh:acme/web/check.yml", "Collaudo completo del sito", "rotto", runs("eeo")),
    card("gh:acme/web/storm.yml", "Spia delle consegne", "rotto", runs("eeeeeeeeee", HOUR)),
    card("launchd:com.acme.disk-check", "com.acme.disk-check", "rotto", runs("e")),
    ...["Copia delle foto", "Indice dei documenti", "Riepilogo dei costi", "Posta dei clienti", "Agenda condivisa"].map((title, i) => card(`gh:acme/web/${i}.yml`, title, "rotto", runs("eo"))),
  ];
  const needsYou = [
    card("gh:acme/web/pay.yml", "Parametri paghe", "te", runs("oo", 90 * DAY), { since: Date.now() - 60 * DAY, reason: "rotta da 60 giorni e nessuno l'ha guardata" }), // allow-italian: the hub's own words
    card("launchd:com.acme.night", "Manutenzione notturna", "te", runs("oeoe"), { reason: "rotta da 8 giorni e nessuno l'ha guardata" }), // allow-italian: the hub's own words
    card("launchd:com.acme.watch", "Concorrenti: novità", "te", runs("ooo", HOUR), { since: Date.now() - HOUR, reason: "Concorrenti: novità: 6 turni LLM senza lavoro («NO_REPLY»)" }), // allow-italian: the hub's own words
  ];
  const all = [...needsYou, ...broken];
  return { checkedAt: Date.now(), verdict: { needsYou: needsYou.length, broken: broken.length, ok: 0, runsToday: 0 }, needsYou, broken, groups: [], own: [], tasks: [], reminders: [], cards: Object.fromEntries(all.map((c) => [c.key, c])), workflows: { byName: [] }, footer: { sources: [{ name: "github", label: "GitHub", ok: false, at: null, pending: false, note: "?" }], hidden: { count: 0, why: [] } } };
}

const agent = (id: string, name: string, folder: string) => ({ id, name, job: "", workspace: `/Users/x/.topics/agents/${folder}`, persona: {}, accounts: [], chats: [], jobs: [], model: { engine: null, perChannel: {} } });

async function stage(page: Page) {
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => url.pathname === "/api/hub/automations", (r) => r.fulfill(json(hubModel())));
  await page.route((url) => url.pathname === "/api/cron/jobs", (r) => r.fulfill(json({ jobs: [] })));
  await page.route((url) => url.pathname === "/api/agent-config", (r) => r.fulfill(json({ agents: [agent("main", "Jarvis", "jarvis"), agent("gtm", "Visione", "gtm")], issues: [], routes: [], health: null })));
  await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems: [{ id: "tool-down:mail", type: "tool-down", severity: "error", sentence: "The tool server is down.", vars: { tool: "mail" }, destination: { section: "tools", ref: "mail" } }, ...["1", "2", "3"].map((ref) => ({ id: `chat-unnamed:${ref}`, type: "chat-unnamed", severity: "warning", sentence: "A chat has no name.", vars: { chat: ref }, destination: { section: "chats", ref } }))], count: 4, types: [] })));
}

async function makeJob(request: APIRequestContext, name: string, schedule: object) {
  // With no mark of the interface it is made by an agent: it waits for the person.
  const made = await request.post(`${E2E_BASE}/api/scheduled-jobs`, { data: { name, createdBy: "external-cli", enabled: false, schedule, action: { kind: "command", argv: ["true"], cwd: "/" } } });
  expect(made.ok(), await made.text()).toBe(true);
}

/** The rows a person sees in a box, without the ones inside a group. */
const rowsOf = (box: Locator) => box.locator("> div > ul > li");
const number = async (at: Locator) => Number((await at.textContent())?.trim() || "0");

let hub: FakeHub | null = null;
let boardId = "";
const topics: string[] = [];

test.beforeAll(async ({ request }) => {
  hub = await startFakeHub(undefined, { automations: true });
  await expect.poll(async () => ((await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: unknown }>).automations?.data !== undefined, { timeout: 30_000 }).toBe(true);
  const home = `${ROOT}/.topics/agents/jarvis`;
  const site = `${ROOT}/site`;
  for (const dir of [home, site]) mkdirSync(dir, { recursive: true });
  const project = await request.post(`${E2E_BASE}/api/projects`, { data: { name: "Sito Orchidea", slug: `sito-${Date.now()}`, path: site } });
  expect(project.ok(), await project.text()).toBe(true);
  boardId = ((await (await request.get(`${E2E_BASE}/api/all-boards/projects`)).json()) as { projects: Array<{ projectId: string; name: string }> }).projects.find((p) => p.name === "Sito Orchidea")!.projectId;
  const chat = await createTopic(request, "Prezzi del sito");
  topics.push(chat.id, (await createTopic(request, "Posta di Jarvis", { projectPath: home })).id);
  const { sessionKey } = (await (await request.get(`${E2E_BASE}/api/topics/${chat.id}`)).json() as { topic?: { sessionKey: string }; sessionKey?: string }).topic ?? { sessionKey: `topic:${chat.id}` };
  const posed = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, { data: { class: "decision", question: ASKED, options: [{ label: "Sì" }, { label: "Domani" }] } });
  expect(posed.ok(), await posed.text()).toBe(true);
  const made = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text: "Logo della testata", status: "todo" } });
  expect(made.ok(), await made.text()).toBe(true);
  // Delivered, not born in review: that is what makes the question the person's.
  const delivered = await request.patch(`${E2E_BASE}/api/boards/${boardId}/tasks/${(await made.json() as { id: string }).id}`, { data: { status: "review", human_ask: CARD_ASKS, human_ask_class: "decision" } });
  expect(delivered.ok(), await delivered.text()).toBe(true);
  for (const name of ["Gare e albi", "Registro della fibra", "Report del mattino", "Pulizia settimanale"]) await makeJob(request, name, { kind: "cron", expr: "*/20 8-12,20-22 * * *", tz: "UTC" });
  await makeJob(request, "Verifica delle modifiche", { kind: "at", at: new Date(Date.now() + 5 * HOUR).toISOString() });
  await makeJob(request, "Ribilanciamento annuale", { kind: "at", at: "2031-12-20T08:00:00.000Z" });
});
test.afterAll(async ({ request }) => {
  await hub?.close();
  const { jobs } = await (await request.get(`${E2E_BASE}/api/scheduled-jobs`)).json() as { jobs: Array<{ id: string }> };
  for (const job of jobs) await request.delete(`${E2E_BASE}/api/scheduled-jobs/${job.id}`, { headers: { "X-Topics-Action-Origin": "interface" } }).catch(() => {});
  for (const id of topics) await request.delete(`${E2E_BASE}/api/topics/${id}`).catch(() => {});
  removeTmpDir(ROOT);
});

async function openNow(page: Page): Promise<Locator> {
  await stage(page);
  await goToApp(page);
  const pane = await openAgentsPlace(page, "now");
  for (const box of ["now-waits", "now-stopped"]) await expect(pane.getByTestId(box)).toHaveAttribute("data-read", "ok", { timeout: 20_000 });
  await expect(pane.getByTestId("now-stopped")).toContainText("Collaudo completo del sito", { timeout: 20_000 });
  return pane;
}

test.beforeEach(async ({ page }) => {
  await resetPaneStore(page.request, []);
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("one screen: who works, what needs you, what is broken, five rows each", async ({ page }) => {
  const pane = await openNow(page);
  const boxes = ["now-work", "now-waits", "now-stopped", "now-next"].map((id) => pane.getByTestId(id));
  const at = await Promise.all(boxes.map(async (box) => (await box.boundingBox())!));
  // Read left to right, then down: the work first, the faults on the second line.
  expect(at[0]!.x).toBeLessThan(at[1]!.x);
  expect(Math.abs(at[0]!.y - at[1]!.y)).toBeLessThan(2);
  expect(at[2]!.y).toBeGreaterThan(at[0]!.y + at[0]!.height - 1);
  for (const box of at) expect(box.y + box.height, "the four boxes are in the screen").toBeLessThanOrEqual(900);
  for (const box of boxes) expect(await rowsOf(box).count()).toBeLessThanOrEqual(5);
  const stopped = pane.getByTestId("now-stopped");
  const total = Number(await stopped.getAttribute("data-count"));
  await expect(stopped.getByTestId("now-more")).toHaveText(`Altre ${total - 5}`);
  await stopped.getByTestId("now-more").click();
  await expect(rowsOf(stopped)).toHaveCount(total);
});

test("what needs you: the questions first, what expires today out of the fold, the rest one row", async ({ page }) => {
  const pane = await openNow(page);
  const waits = pane.getByTestId("now-waits");
  const chat = waits.getByTestId("now-row").filter({ hasText: ASKED });
  await expect(chat).toContainText("Prezzi del sito");
  // The card is the Board's: one row at the foot, in no number of this page.
  await expect(waits.getByText(CARD_ASKS)).toHaveCount(0);
  await expect(rowsOf(waits).last()).toHaveText("1 card aspetta te");
  await expect(page.getByTestId("board-count-review")).toHaveText("1");
  // One question, one due today, one row for the other five.
  await expect(waits).toHaveAttribute("data-count", "3");
  const order = await rowsOf(waits).allInnerTexts();
  const expiring = order.findIndex((text) => text.includes("Verifica delle modifiche"));
  expect(order.findIndex((text) => text.includes(ASKED))).toBeLessThan(expiring);
  expect(order[expiring]).toMatch(/(Oggi|Domani) alle \d{2}:\d{2}/);
  // Five others: one row, which opens on them with their commands and when they would run, in words.
  const group = waits.getByTestId("now-switch-on-all");
  await expect(group).toContainText("5 automazioni da accendere");
  await expect(waits.getByText("Gare e albi")).toHaveCount(0);
  await group.click();
  const fair = waits.getByTestId("now-row").filter({ hasText: "Gare e albi" });
  await expect(fair).toContainText("Più volte al giorno");
  await expect(fair.getByTestId("now-switch-on")).toBeVisible();
  await expect(waits.getByTestId("now-row").filter({ hasText: "Ribilanciamento annuale" })).toContainText("2031");
  await expect(waits).not.toContainText("*/20");
  await waits.getByTestId("now-cards").getByRole("button").click();
  await expect(page.getByText("Logo della testata").first()).toBeVisible({ timeout: 20_000 });
  await openAgentsPlace(page, "now");
  await chat.getByTestId("now-answer").click();
  await expect(page.getByTestId("open-question-options").first()).toBeVisible({ timeout: 20_000 });
});

test("the tile of the column and «Now» say one number, the sum of what waits and what is broken", async ({ page }) => {
  const pane = await openNow(page);
  const sum = async () => Number(await pane.getByTestId("now-waits").getAttribute("data-count")) + Number(await pane.getByTestId("now-stopped").getAttribute("data-count"));
  const tile = page.getByTestId("sidebar-agents-waiting");
  await expect.poll(async () => (await number(tile)) - (await sum())).toBe(0);
  await expect.poll(async () => (await number(pane.getByTestId("agents-place-now").locator("span[title]"))) - (await sum())).toBe(0);
  // From another place of the page, and with the page not open yet, it stays the same.
  const said = await sum();
  await pane.getByTestId("agents-place-channels").click();
  await expect(tile).toHaveText(String(said));
  await resetPaneStore(page.request, []);
  const jobsRead = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/scheduled-jobs", { timeout: 30_000 });
  await page.reload();
  await expect(page.getByTestId("agents-now")).toHaveCount(0);
  await jobsRead;
  await expect(tile).toHaveText(String(said), { timeout: 30_000 });
});

test("a fault is one row with how many and since when; what recovered is gone; no label for a name", async ({ page }) => {
  const pane = await openNow(page);
  const stopped = pane.getByTestId("now-stopped");
  await stopped.getByTestId("now-more").click();
  const row = (text: string) => stopped.getByTestId("now-row").filter({ hasText: text });
  await expect(row("Collaudo completo del sito")).toHaveCount(1);
  await expect(row("Collaudo completo del sito")).toContainText("Fallita 2 volte di fila, la prima");
  await expect(row("Spia delle consegne")).toContainText("Fallita almeno 10 volte di fila");
  await expect(row("Parametri paghe")).toContainText("Rotta da 60 giorni");
  for (const over of ["Manutenzione notturna", "Concorrenti", "NO_REPLY", "com.acme"]) await expect(pane.getByTestId("agents-now")).not.toContainText(over);
  await expect(stopped.getByTestId("now-in-hand")).toHaveText("Nessun agente ci lavora");
  await expect(stopped.getByTestId("now-notices")).toHaveText("3 avvisi che non fermano niente");
  // Its label is where the technical things are.
  await row("Automazione su Mac, ogni giorno alle 4:55").getByRole("button").first().click();
  const opened = pane.locator('[data-testid="automation-row"][data-key="launchd:com.acme.disk-check"]');
  await expect(opened).toHaveAttribute("data-open", "true", { timeout: 20_000 });
  await expect(automationHead(opened)).toContainText("Automazione su Mac");
  await opened.getByTestId("automation-tech").locator("summary").click();
  await expect(opened.getByTestId("automation-tech-label")).toHaveText("com.acme.disk-check");
});

test("the agent known by two ids is listed once, and its old address opens its page", async ({ page }) => {
  const pane = await openNow(page);
  await expect(pane.getByTestId("agents-place-agent")).toHaveText(["Jarvis", "Visione"]);
  await page.evaluate(() => { window.location.hash = "#agenti/jarvis"; });
  await expect(page.getByTestId("agent-detail")).toContainText("Jarvis");
  await expect(page.getByTestId("agent-activity-now")).toContainText("Posta di Jarvis");
});

test("every width, light and dark: nothing overflows, nothing unreadable", async ({ page }, info) => {
  const pane = await openNow(page);
  const now = pane.getByTestId("agents-now");
  for (const width of [3440, 1440, 834, 768, 390, 375]) {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
    await expect(now).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => now.evaluate((el) => el.scrollWidth - el.clientWidth), { message: `overflows at ${width}` }).toBeLessThanOrEqual(1);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.addScriptTag({ path: AXE_PATH });
      const violations = await page.evaluate(async () => {
        const { axe } = window as unknown as { axe: { run(context: unknown, options: unknown): Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } };
        return (await axe.run({ include: [['[data-testid="agents-now"]']] }, { resultTypes: ["violations"] })).violations.map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 160)}`);
      });
      expect(violations, `${width} ${colorScheme}`).toEqual([]);
      await page.screenshot({ path: info.outputPath(`agents-now-${width}-${colorScheme}.png`) });
    }
  }
});
