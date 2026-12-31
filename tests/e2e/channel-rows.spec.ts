/**
 * A project's chat channels as rows of the column: none, one and twelve; a
 * message arriving with the page open; the reading, with the agent's answers;
 * the service gone; the first frame of a reload. The channel service is a
 * made-up file in the isolated home, the projects are real.
 *
 * Video on: the recording is the proof.
 *
 * @covers CHANNEL-ROW-01
 * @covers CHANNEL-ROW-02
 * @covers CHANNEL-ROW-03
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedTopicIntoSidebar } from "./helpers/api-fixtures";
import { behindTheBar } from "./helpers/behind-bar";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { expectEvenRhythm, projectStep } from "./helpers/motion-contract";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const SHOTS = "test-results/visual-proof";
const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");
const DB = join(E2E_HOME, "Library", "Application Support", "jarvis-channels", "channels.sqlite");
const ROOT = `${canonicalTmpRoot()}/e2e-channel-rows-${Date.now()}`;
// The column names a project after its folder.
const PROJECTS = { acquario: ["800"], bosco: Array.from({ length: 12 }, (_, i) => String(810 + i)), cometa: [] as string[] };
const ids = new Map<string, string>();
const topics: string[] = [];
const MIN = 60_000;
const start = Date.now();

const sql = (...statements: string[]) => { execFileSync("sqlite3", [DB, statements.join("\n")]); };
let turnId = 100;
const received = (chat: string, title: string, who: string, text: string, ago: number, status = "done", service = "discord") =>
  `INSERT INTO turns VALUES (${turnId++}, '${service}', '${chat}', '', 'group', '${text}', '${status}', ${start - ago}, '${JSON.stringify({ chat_title: title, sender_name: who, agent: "ada", owner: false })}');`;
const logged = (chat: string, who: string, text: string, ago: number, service = "discord") => `INSERT INTO chat_log VALUES ('${service}', '${chat}', '', ${start - ago}, '${who}', '${text}');`;

/** Said right now, whatever time the run has taken: a channel already read is read up to now. */
const sinceStart = () => start - Date.now();

const row = (page: Page, chat: string) => page.locator(`[data-testid="channel-side-row"][data-chat="${chat}"]`);
const rows = (page: Page) => page.getByTestId("channel-side-row");
const more = (page: Page) => page.getByTestId("channel-more");
const shell = (page: Page, name: string): Locator => page.locator("[data-project-shell]").filter({ has: page.getByTestId(`project-toggle-${name}`) });

async function expand(page: Page, name: string, open = true) {
  const chevron = page.getByTestId(`project-chevron-${name}`);
  await expect(chevron).toBeVisible({ timeout: 20_000 });
  // The saved state may arrive between the reading and the click, and the click would undo it: asked again.
  await expect(async () => {
    if ((await chevron.getAttribute("aria-expanded")) !== String(open)) await chevron.click();
    await expect(chevron).toHaveAttribute("aria-expanded", String(open), { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

async function openColumn(page: Page): Promise<void> {
  // On a phone the column is a drawer that remembers where it was: it starts shut otherwise.
  await page.addInitScript(() => {
    try { localStorage.setItem("topics-mobile-drawer-collapsed", "0"); } catch { /* private mode */ }
  });
}

test.beforeAll(async ({ request }) => {
  mkdirSync(dirname(DB), { recursive: true });
  // A retry writes the same channels a little later: against the readings of the failed attempt they would all be news.
  expect((await request.put(`${E2E_BASE}/api/ui-state/channel-reads`, { data: {} })).ok()).toBe(true);
  sql(
    "DROP TABLE IF EXISTS turns; DROP TABLE IF EXISTS chat_log; DROP TABLE IF EXISTS threads;",
    "CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT);",
    "CREATE TABLE chat_log (channel TEXT, chat TEXT, thread TEXT, t INTEGER, who TEXT, text TEXT);",
    "CREATE TABLE threads (chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT);",
    received("800", "#lancio", "Marta", "Ho rivisto la pagina prezzi con Leo.", 3000 * MIN),
    received("800", "#lancio", "Marta", "Il piano di mezzo si legge bene, il terzo no.", 90 * MIN),
    logged("800", "Marta (123456)", "Il piano di mezzo si legge bene, il terzo no.", 90 * MIN),
    logged("800", "Ada", "Il terzo piano ha una riga in più degli altri. La accorcio.", 88 * MIN),
    "INSERT INTO threads VALUES ('800', '9', 'Prezzi nuovi', 'https://chat.example/studio/9', NULL);",
    ...PROJECTS.bosco.map((chat, i) => received(chat, `#canale-${String(i + 1).padStart(2, "0")}${i === 0 ? "-con-un-nome-molto-lungo-da-accorciare" : ""}`, "Leo", "Buongiorno", (i + 2) * 60 * MIN, "done", i % 3 === 1 ? "whatsapp" : "discord")),
  );
  for (const [name, channelChats] of Object.entries(PROJECTS)) {
    const path = `${ROOT}/${name}`;
    mkdirSync(path, { recursive: true });
    const made = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${Date.now()}`, path } });
    expect(made.ok(), await made.text()).toBe(true);
    ids.set(name, (await made.json() as { id: string }).id);
    const linked = await request.patch(`${E2E_BASE}/api/projects/${ids.get(name)}`, { data: { channelChats }, headers: { "X-Topics-Action-Origin": "interface" } });
    expect(linked.ok(), await linked.text()).toBe(true);
    const topic = await createTopic(request, `Chat di ${name}`, { projectPath: path });
    topics.push(topic.id);
  }
});

test.afterAll(async ({ request }) => {
  for (const id of topics) await deleteTopic(request, id).catch(() => {});
  for (const id of ids.values()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
  chmodSync(dirname(DB), 0o755);
  if (existsSync(`${DB}.away`)) renameSync(`${DB}.away`, DB);
  sql("DELETE FROM turns; DELETE FROM chat_log; DELETE FROM threads;");
  removeTmpDir(ROOT);
});

test.beforeEach(async ({ page }) => {
  await resetPaneStore(page.request, []);
  for (const id of topics) await seedTopicIntoSidebar(page.request, id);
  for (const [i, name] of Object.keys(PROJECTS).entries()) await seedProjectInnerChats(page.request, `${ROOT}/${name}`, [topics[i]!]);
});

test("a channel is a row like a chat's; one click reads it, with the agent's answers", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expand(page, "acquario");
  const channel = row(page, "800");
  await expect(channel).toHaveText(/#lancio/, { timeout: 20_000 });
  // The row's own past is not news.
  await expect(channel.getByTestId("row-state")).toHaveCount(0);

  // The box of the chat beside it, as tall as a row with one line of words: a channel says its name alone.
  const chat = shell(page, "acquario").locator('.row-card:has([data-row-name="chat"])').first();
  await expect(chat).toBeVisible();
  const box = (l: Locator) => l.evaluate((el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return { x: Math.round(r.x), w: Math.round(r.width), h: Math.round(r.height), radius: s.borderRadius }; });
  expect(await box(channel)).toEqual({ ...await box(chat), h: 34 });

  await channel.click();
  const pane = page.getByTestId("channel-pane");
  await expect(pane.getByRole("heading")).toHaveText(/› #lancio/);
  await expect(pane.getByTestId("channel-line")).toHaveCount(3);
  await expect(pane.locator('[data-testid="channel-line"][data-by="agent"]')).toContainText("Ada");
  await expect(pane.getByTestId("channel-answers-from")).toHaveCount(1);
  await expect(pane).not.toContainText("123456");
  await expect(pane.getByTestId("channel-open-link")).toHaveText("Apri in Discord");
  await expect(pane.locator("textarea, input, [contenteditable=true]")).toHaveCount(0);
  await expect(channel).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "#lancio" })).toBeVisible();

  // The right click: reading and copying, nothing that writes to the channel.
  await channel.click({ button: "right" });
  await expect(page.getByTestId("channel-row-menu").getByRole("menuitem")).toHaveText(["Leggi", "Copia nome", "Regole del canale"]);
  await page.keyboard.press("Escape");

  await page.addScriptTag({ path: AXE_PATH });
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; help: string }> }> } }).axe;
    return (await axe.run({ include: [['[data-testid="channel-pane"]']] }, { resultTypes: ["violations"] })).violations.map((v) => `${v.id}: ${v.help} ${JSON.stringify((v as unknown as { nodes: Array<{ html: string }> }).nodes.map((n) => n.html.slice(0, 200)))}`);
  });
  expect(violations).toEqual([]);
});

test("a message arrives with the page open: the row says it, the folded project says it for the channel, reading clears it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expand(page, "acquario");
  await expect(row(page, "800")).toBeVisible({ timeout: 20_000 });
  // The baseline is written before anything new comes.
  await expect.poll(async () => (await (await page.request.get(`${E2E_BASE}/api/ui-state/channel-reads`)).json() as { value?: Record<string, number> }).value?.["800"] ?? 0).toBeGreaterThan(0);
  sql(received("800", "#lancio", "Leo", "Sul telefono il pulsante va a capo.", sinceStart()), received("800", "#lancio", "Marta", "Va bene così?", sinceStart() - 1_000, "pending"));
  // One state per row: while it answers, that is what the row says.
  await expect(row(page, "800").getByRole("img", { name: "Sta rispondendo" })).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: `${SHOTS}/channel-rows-news-1440.png` });
  await expand(page, "acquario", false);
  await expect(row(page, "800")).toHaveCount(0);
  // The shut project has the sign of news, and names the channel.
  await expect(shell(page, "acquario").locator('[data-testid="row-state"][title*="#lancio"]')).toHaveAttribute("data-state", "unread");
  await expand(page, "acquario");

  await row(page, "800").click();
  const pane = page.getByTestId("channel-pane");
  await expect(pane.getByTestId("channel-news")).toHaveText("2 nuovi");
  await expect(pane.getByTestId("channel-answering")).toContainText("sta rispondendo");
  await page.screenshot({ path: `${SHOTS}/channel-reading-1440.png` });
  await expect.poll(async () => (await (await page.request.get(`${E2E_BASE}/api/ui-state/channel-reads`)).json() as { value: Record<string, number> }).value["800"]).toBeGreaterThan(start);

  // The answer comes in while it is being read.
  sql(`UPDATE turns SET status = 'done';`, logged("800", "Ada", "Fatto: il pulsante resta su una riga.", sinceStart() - 1_000));
  await expect(pane.getByTestId("channel-line").last()).toContainText("Fatto: il pulsante resta su una riga.", { timeout: 20_000 });
  await expect(pane.getByTestId("channel-answering")).toHaveCount(0);
});

test("none, one and twelve, at the four widths in both themes", async ({ page }) => {
  for (const width of [1440, 768, 3440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 375) await openColumn(page);
    await goToApp(page);
    for (const name of Object.keys(PROJECTS)) await expand(page, name);
    await expect(shell(page, "cometa").getByTestId("channel-side-row")).toHaveCount(0);
    await expect(shell(page, "acquario").getByTestId("channel-side-row")).toHaveCount(1);
    await expect(shell(page, "bosco").getByTestId("channel-side-row")).toHaveCount(3);
    await expect(more(page)).toHaveText("Altri 9 canali");
    const spill = await rows(page).evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).length);
    expect(spill, `rows wider than the column at ${width}`).toBe(0);
    if (width === 375) expect((await rows(page).first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (width !== 375) await row(page, "800").click();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${SHOTS}/channel-rows-${width}${colorScheme === "dark" ? "-dark" : ""}.png` });
    }
    if (width === 375) {
      await row(page, "800").click();
      await expect(page.getByTestId("channel-pane")).toBeVisible();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: `${SHOTS}/channel-reading-375${colorScheme === "dark" ? "-dark" : ""}.png` });
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
  }
});

/** What the column gives a row: its shape, where its time ends, and how far its sign is from its name. */
const shapeAndEnd = (l: Locator) => l.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const css = getComputedStyle(el);
  const clip = el.querySelector(":scope > .row-end")!.getBoundingClientRect();
  const box = (s: string) => { const b = el.querySelector(`:scope > .row-end ${s}`)?.getBoundingClientRect(); return b && b.width > 0 && b.top < clip.bottom - 1 && b.bottom > clip.top + 1 ? b : null; };
  const time = box(".row-end-time");
  const sign = el.querySelector(".state-sign")?.getBoundingClientRect();
  const name = el.querySelector("[data-row-name]")!;
  const words = document.createRange();
  words.selectNodeContents(name);
  const nameEnd = Math.min(words.getBoundingClientRect().right, name.getBoundingClientRect().right);
  const edge = r.right - parseFloat(css.paddingRight) - parseFloat(css.borderRightWidth);
  return { height: r.height, radius: css.borderRadius, right: r.right, endOff: time ? Math.round(edge - time.right) : 0, step: sign ? sign.left - nameEnd : null };
});

for (const view of [
  { name: "the column at 256", width: 1440, height: 1000, touch: false },
  { name: "the phone at 390", width: 390, height: 844, touch: true },
]) {
  test(`a channel takes its shape, step and order from the column (${view.name})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch, deviceScaleFactor: 2 });
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth: 256 })));
      if (view.touch) await openColumn(page);
      await goToApp(page);
      for (const name of Object.keys(PROJECTS)) await expand(page, name);
      await expect(shell(page, "bosco").getByTestId("channel-side-row")).toHaveCount(3, { timeout: 20_000 });
      await expect(shell(page, "cometa").getByTestId("channel-side-row")).toHaveCount(0);
      const [counted, chat] = [PROJECTS.bosco[1]!, PROJECTS.bosco[2]!];
      // The baseline is written before anything new comes.
      await expect.poll(async () => (await (await page.request.get(`${E2E_BASE}/api/ui-state/channel-reads`)).json() as { value?: Record<string, number> }).value?.[counted] ?? 0).toBeGreaterThan(0);
      sql(received(counted, "#canale-02", "Leo", "Una cosa nuova", 0));
      const unread = row(page, counted).getByTestId("row-state");
      await expect(unread).toHaveAttribute("data-state", "unread", { timeout: 20_000 });

      const ofChat = await shapeAndEnd(shell(page, "bosco").locator('.row-card:has([data-row-name="chat"])').first());
      for (const id of [counted, chat]) {
        const seen = await shapeAndEnd(row(page, id));
        expect({ height: seen.height, radius: seen.radius, right: seen.right }, id).toEqual({ height: view.touch ? 44 : 34, radius: ofChat.radius, right: ofChat.right });
        expect(Math.abs(seen.endOff), `${id}: the time ends at the right edge`).toBeLessThanOrEqual(1);
        if (id === counted) expect(Math.abs(seen.step! - 6), "the sign, one step after the name").toBeLessThanOrEqual(0.6);
      }
      await expectEvenRhythm(shell(page, "bosco").locator(".row-card"), projectStep(view.touch), `the rows of a project with channels (${view.name})`);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: `${SHOTS}/channel-column-${view.touch ? 390 : 256}-${colorScheme}.png` });
      }
    } finally {
      await context.close();
    }
  });
}

test("three channels, then the others under one row: news brings one out, the row unrolls below itself and is remembered", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await goToApp(page);
  await expand(page, "bosco");
  const crowded = shell(page, "bosco");
  const listed = crowded.getByTestId("channel-side-row");
  await expect(more(page)).toHaveText("Altri 9 canali", { timeout: 20_000 });
  await expect(listed).toHaveCount(3);
  // Together, and before the chats.
  const order = () => crowded.locator('.row-card [data-row-name]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.rowName).slice(1));
  expect(await order()).toEqual(["channel", "channel", "channel", "more-channels", "chat"]);

  const far = PROJECTS.bosco[7]!;
  await expect(row(page, far)).toHaveCount(0);
  sql(received(far, "#canale-08", "Leo", "Qui serve una mano", 0));
  await expect(row(page, far).getByTestId("row-state")).toHaveAttribute("data-state", "unread", { timeout: 20_000 });
  await expect(more(page)).toHaveText("Altri 9 canali");
  await expect(listed).toHaveCount(3);

  const top = async () => Math.round((await more(page).boundingBox())!.y);
  const before = await top();
  await more(page).click();
  await expect(more(page)).toHaveAttribute("aria-expanded", "true");
  await expect(listed).toHaveCount(12);
  await expect.poll(top, { message: "the row stays where it was pressed" }).toBe(before);
  await expectEvenRhythm(crowded.locator(".row-card"), projectStep(), "the project with every channel open");
  await page.reload();
  await expect(more(page)).toHaveAttribute("aria-expanded", "true", { timeout: 20_000 });
  await expect(listed).toHaveCount(12);
  await more(page).click();
  await expect(listed).toHaveCount(3);
});

test("the service gone: the rows stay and say so; a reload draws them from the device, before any answer", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expand(page, "acquario");
  await expect(row(page, "800")).toHaveText(/#lancio/, { timeout: 20_000 });
  sql("PRAGMA wal_checkpoint(TRUNCATE);");
  renameSync(DB, `${DB}.away`);
  // Where the service's own command is installed, the server's list of its jobs makes the file again, empty.
  chmodSync(dirname(DB), 0o555);
  await expect(row(page, "800").getByTestId("row-end")).toHaveText("Non collegato", { timeout: 20_000 });
  await expect(row(page, "800")).toHaveText(/#lancio/);
  // Its project counts it as an error and says it with the same red, open and shut (LAYOUT-47).
  const parent = page.locator(".row-card").filter({ has: page.getByTestId("project-toggle-acquario") });
  const sign = parent.locator('.state-sign:not([data-state="working"])');
  await expect(sign).toHaveAttribute("data-state", "error");
  await expect(sign).toHaveAttribute("title", /error/);
  await page.screenshot({ path: `${SHOTS}/channel-rows-down-1440.png` });
  const said = await sign.textContent();
  await expand(page, "acquario", false);
  await expect(parent.locator("> .row-end")).toHaveAttribute("data-fill", "error");
  await expect(sign).toHaveText(said!);
  await page.screenshot({ path: `${SHOTS}/channel-rows-down-shut-1440.png` });
  await expand(page, "acquario");

  // The server never answers this time: what is on screen comes from the device.
  await page.route((url) => url.pathname === "/api/agent-channels/column", () => {});
  await page.reload();
  await expect(row(page, "800")).toHaveText(/#lancio.*Non collegato/, { timeout: 20_000 });

  chmodSync(dirname(DB), 0o755);
  renameSync(`${DB}.away`, DB);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await expect(row(page, "800").getByTestId("row-end")).not.toHaveText("Non collegato", { timeout: 20_000 });
});

test("CHROME-UNDER-04i: a channel has no second row under its tab, and what people wrote passes behind the bar", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
  sql(...Array.from({ length: 60 }, (_, i) => received("811", "#canale-02", "Leo", `Riga ${i}`, 30 * MIN - i * 1000, "done", "whatsapp")));
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expand(page, "bosco");
  await row(page, "811").click();
  const pane = page.getByTestId("channel-pane");
  await expect(pane.getByTestId("channel-line").nth(40)).toBeAttached({ timeout: 20_000 });
  await expect(page.locator(".pane-chrome-bar").getByTestId("channel-place")).toContainText("bosco");
  const rest = await behindTheBar(page, 0);
  expect(rest.behind, "nothing hidden at rest").toEqual([]);
  expect(rest.first, "the first line rests below the bar").toBeGreaterThanOrEqual(-1);
  expect(rest.first, "and right after it").toBeLessThanOrEqual(64);
  let passed: string[] = [];
  for (const by of [60, 90, 120, 160, 220]) if (!passed.length) passed = (await behindTheBar(page, by)).behind;
  expect(passed, "the conversation passes behind the bar").not.toEqual([]);
});

for (const width of [834, 390]) test(`CHROME-UNDER-04h: at ${width} the project is still named beside the channel's mark, cut when it is long`, async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
  await page.setViewportSize({ width, height: 844 });
  await openColumn(page);
  await goToApp(page);
  await expand(page, "bosco");
  await row(page, "811").click();
  const place = page.locator(".pane-chrome-bar").getByTestId("channel-place");
  const name = place.getByText("bosco", { exact: true });
  await expect(name).toBeVisible({ timeout: 20_000 });
  expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "a short name is whole").toBe(true);
  const cut = await name.evaluate((el) => {
    el.textContent = "un-progetto-con-un-nome-che-non-finisce-piu";
    const own = el.getBoundingClientRect();
    return { width: own.width, right: own.right, cut: el.scrollWidth > el.clientWidth };
  });
  expect(cut.cut).toBe(true);
  expect(cut.width, "enough letters to know it").toBeGreaterThan(60);
  expect(cut.right).toBeLessThanOrEqual(width);
  if (width === 390) {
    const title = page.getByTestId("mobile-pane-title-text");
    expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "the channel keeps its name").toBe(true);
  }
});
