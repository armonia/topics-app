/**
 * Text typed in a file and not saved is never lost, whatever happens to its
 * window (WINDOW-08). Two pages on one server, the shell faked. Runs on
 * Chromium and on WebKit, the engine of the desktop app.
 *
 * @covers WINDOW-08
 */
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { calls, closeAsked, openAsked, openWindow, shot, tabOf } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000, retries: 0 });

const ROOT = canonicalTmpDir("e2e-unsaved");
const SITE = join(ROOT, "sito-armonia");
const SHOP = join(ROOT, "bottega");
const NOTES = "appunti.txt";
const OTHER = "prezzi.txt";
const FILE = join(SITE, NOTES);
const FILE_TAB = "file:7f3c1f8e-1111-4222-8333-444455556666";
/** The same file in a second tab, for the tests that want one. */
const TWIN_TAB = "file:7f3c1f8e-1111-4222-8333-444455557777";
const SHOP_TAB = "file:7f3c1f8e-1111-4222-8333-444455558888";
const filesTab = (project: string) => `files:${encodeURIComponent(project)}`;
const ON_DISK = "Prima riga\n";
let chats: string[] = [];

test.beforeEach(async ({ request }) => {
  chats = [];
  for (const project of [SITE, SHOP]) {
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, NOTES), ON_DISK);
    writeFileSync(join(project, OTHER), "Listino\n");
    chats.push((await createTopic(request, `Lavoro in ${project === SITE ? "sito" : "bottega"}`, { projectPath: project })).id);
  }
  await resetPaneStore(request, []);
  await seedProjectInnerPanes(request, SITE, [
    { id: FILE_TAB, type: "file", title: NOTES, filePath: FILE } as never,
    { id: filesTab(SITE), type: "files", title: "File" },
  ], [chats[0]!]);
  await seedProjectInnerPanes(request, SHOP, [
    { id: SHOP_TAB, type: "file", title: NOTES, filePath: join(SHOP, NOTES) } as never,
  ], [chats[1]!]);
  await seedProjectPane(request, SITE);
});
const withTwin = (request: APIRequestContext) => seedProjectInnerPanes(request, SITE, [
  { id: FILE_TAB, type: "file", title: NOTES, filePath: FILE } as never,
  { id: TWIN_TAB, type: "file", title: NOTES, filePath: FILE } as never,
], [chats[0]!]);
test.afterEach(async ({ request }) => {
  for (const id of chats) await deleteTopic(request, id);
});
test.afterAll(() => removeTmpDir(ROOT));

/** The editor on show: a file tab, or the one inside the «File» tab. */
const editorOf = (page: Page) => page.locator('[data-testid="file-pane"] .cm-content, [data-testid="editor-tabs"] .cm-content').filter({ visible: true }).first();
const inProject = (page: Page, id: string) => page.getByTestId("project-window").filter({ visible: true }).locator(`[data-pane-id="${id}"]`);
const tearOff = (page: Page, id: string) =>
  page.evaluate((paneId) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [paneId] }, cancelable: true })), id);

async function openMain(context: BrowserContext, project = "sito-armonia"): Promise<Page> {
  const main = await openWindow(context, "main");
  await goToApp(main);
  await main.getByTestId(`project-toggle-${project}`).click();
  return main;
}

async function showFile(page: Page, tab = FILE_TAB): Promise<void> {
  await inProject(page, tab).click();
  await expect(editorOf(page)).toContainText("Prima riga", { timeout: 15_000 });
}

/** Is this text kept, on this device, as not saved? */
const isKept = (page: Page, text: string) =>
  page.evaluate((t) => Object.values({ ...localStorage }).some((v) => v.includes(t)), text);
/** Read, and past the question of who holds its unsaved text. */
const ready = (page: Page) => expect(editorOf(page)).not.toHaveAttribute("aria-readonly", "true", { timeout: 15_000 });

/** Typed at the end of the file on show: an editor on screen takes every letter. */
async function type(page: Page, text: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.press("Meta+ArrowDown");
  await page.keyboard.type(text);
  await expect(editorOf(page)).toContainText(text);
}

/** Opened from the tree of the «File» tab. */
async function openInTree(page: Page, name: string): Promise<void> {
  await page.getByTestId("file-tree").filter({ visible: true }).getByText(name, { exact: true }).click();
  await expect(page.locator(`[data-editor-tab$="/${name}"]`)).toBeVisible();
}

test("a whole project dragged out takes the text of its files along, and brings it back", async ({ context }) => {
  const main = await openMain(context);
  await showFile(main);
  await type(main, "scritta nel progetto");
  const projectId = (await main.locator('[data-pane-id^="project:"]').first().getAttribute("data-pane-id"))!;
  await tearOff(main, projectId);
  const { page: torn, spaceId } = await openAsked(context, main);
  await inProject(torn, FILE_TAB).click({ timeout: 15_000 });
  await expect(editorOf(torn)).toContainText("scritta nel progetto", { timeout: 15_000 });
  await type(torn, " e ancora di là");
  await closeAsked(main, torn, spaceId);
  await main.getByTestId("project-toggle-sito-armonia").click();
  await inProject(main, FILE_TAB).click({ timeout: 15_000 });
  await expect(editorOf(main)).toContainText("scritta nel progetto e ancora di là", { timeout: 15_000 });
});

test("the keys of a project are never on the device: leaving the tab keeps them, a reload asks first", async ({ context, request }) => {
  const env = join(SITE, ".env");
  writeFileSync(env, "SHOP_KEY=on-disk\n");
  await seedProjectInnerPanes(request, SITE, [
    { id: FILE_TAB, type: "file", title: ".env", filePath: env } as never,
    { id: filesTab(SITE), type: "files", title: "File" },
  ], [chats[0]!]);
  const main = await openMain(context);
  await inProject(main, FILE_TAB).click();
  await expect(editorOf(main)).toContainText("on-disk", { timeout: 15_000 });
  await type(main, "NEW_KEY=typed-here");
  await expect(main.getByTestId("unsaved-notice")).toHaveAttribute("data-kind", "secret");
  expect([await isKept(main, "typed-here"), await isKept(main, "on-disk")]).toEqual([false, false]);
  // Its place is taken by another tab, then it comes back: the same window has it.
  await inProject(main, filesTab(SITE)).click();
  await inProject(main, FILE_TAB).click();
  await expect(editorOf(main)).toContainText("typed-here");
  const asked: string[] = [];
  main.on("dialog", (d) => { asked.push(d.type()); void d.accept(); });
  await main.reload();
  expect(asked).toEqual(["beforeunload"]);
  await expect(editorOf(main)).toContainText("on-disk", { timeout: 15_000 });
  await expect(editorOf(main)).not.toContainText("typed-here");
  expect([await isKept(main, "typed-here"), await isKept(main, "on-disk")]).toEqual([false, false]);
  expect(readFileSync(env, "utf8")).toBe("SHOP_KEY=on-disk\n");
});

test("the «File» tab keeps the text of every file open in it, not only the one on show", async ({ context }) => {
  const main = await openMain(context);
  await inProject(main, filesTab(SITE)).click();
  await tearOff(main, filesTab(SITE));
  const { page: torn, spaceId } = await openAsked(context, main);
  await openInTree(torn, NOTES);
  await type(torn, "appunto nuovo");
  await openInTree(torn, OTHER);
  await type(torn, "pane 3 euro");
  await closeAsked(main, torn, spaceId);
  await inProject(main, filesTab(SITE)).click({ timeout: 15_000 });
  for (const [name, text] of [[NOTES, "appunto nuovo"], [OTHER, "pane 3 euro"]] as const) {
    await main.locator(`[data-editor-tab$="/${name}"]`).click({ timeout: 15_000 });
    await expect(editorOf(main)).toContainText(text, { timeout: 15_000 });
  }
  expect(readFileSync(FILE, "utf8")).toBe(ON_DISK);
});

test("a save right after the last key leaves no old copy behind", async ({ context }) => {
  const main = await openMain(context);
  await showFile(main);
  await tearOff(main, FILE_TAB);
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(editorOf(torn)).toContainText("Prima riga", { timeout: 15_000 });
  await torn.clock.install();
  await type(torn, "salvata subito");
  await torn.keyboard.press("Meta+s");
  await expect.poll(() => readFileSync(FILE, "utf8")).toContain("salvata subito");
  // Any write still pending lands now.
  await torn.clock.runFor(1_000);
  await expect.poll(() => torn.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("unsaved-text:")))).toEqual([]);
  writeFileSync(FILE, "Prima riga\nriscritta dall'agente\n");
  await closeAsked(main, torn, spaceId);
  await inProject(main, FILE_TAB).click({ timeout: 15_000 });
  await expect(editorOf(main)).toContainText("riscritta dall'agente", { timeout: 15_000 });
  await expect(editorOf(main)).not.toContainText("salvata subito");
});

test("the same file open in two windows: neither takes the other's text", async ({ context, request }) => {
  await withTwin(request);
  const main = await openMain(context);
  // On the chat: torn off from the file, the twin would open at once, before the typing.
  await main.getByTestId("project-window").filter({ visible: true }).locator("[data-pane-id]").filter({ hasText: "Lavoro in sito" }).click();
  await tearOff(main, FILE_TAB);
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(editorOf(torn)).toContainText("Prima riga", { timeout: 15_000 });
  await type(torn, "scritta di là");
  await expect.poll(() => isKept(torn, "scritta di là")).toBe(true);
  await inProject(main, TWIN_TAB).click();
  await expect(editorOf(main)).toContainText("Prima riga", { timeout: 15_000 });
  await ready(main);
  await expect(editorOf(main)).not.toContainText("scritta di là");
  // That tab closes, and then the window.
  await main.keyboard.press("Meta+w");
  await expect(inProject(main, TWIN_TAB)).toHaveCount(0);
  await closeAsked(main, torn, spaceId);
  await inProject(main, FILE_TAB).click({ timeout: 15_000 });
  await expect(editorOf(main)).toContainText("scritta di là", { timeout: 15_000 });
});

test("a file changed on disk meanwhile: both versions are shown, and nothing is overwritten without a yes", async ({ context }) => {
  const main = await openMain(context);
  await showFile(main);
  await type(main, "la mia riga");
  writeFileSync(FILE, "Prima riga\nriga dell'agente\n");
  await main.keyboard.press("Meta+s");
  const notice = main.getByTestId("unsaved-notice");
  await expect(notice).toHaveAttribute("data-kind", "conflict");
  expect(readFileSync(FILE, "utf8")).toBe("Prima riga\nriga dell'agente\n");
  await expect(editorOf(main)).toContainText("la mia riga");
  // The choice fits, whole, at every width.
  for (const width of [375, 768, 3440, 1440]) {
    await main.setViewportSize({ width, height: 900 });
    await expect(notice).toHaveAttribute("data-kind", "conflict", { timeout: 15_000 });
    for (const name of ["Confronta", "Scarta il mio testo", "Salva il mio testo"]) {
      // Across 768 px the editor is made again: for a moment there is no button.
      await expect.poll(async () => {
        const box = await notice.getByRole("button", { name }).boundingBox();
        return !!box && box.x >= 0 && box.x + box.width <= width;
      }).toBe(true);
    }
    await shot(main, `conflict-${width}`);
  }
  await notice.getByRole("button", { name: "Confronta" }).click();
  await expect(main.getByTestId("unsaved-compare")).toContainText("riga dell'agente");
  await expect(main.getByTestId("unsaved-compare")).toContainText("la mia riga");
  // Each side says what it is, and the text is not there twice.
  const sides = main.getByTestId("unsaved-compare").locator(".cm-mergeViewEditor");
  await expect(sides.nth(0)).toContainText("Nel file");
  await expect(sides.nth(0)).toContainText("riga dell'agente");
  await expect(sides.nth(1)).toContainText("Il tuo testo");
  await expect(sides.nth(1)).toContainText("la mia riga");
  await expect(main.getByTestId("file-pane").locator(".cm-content").filter({ visible: true })).toHaveCount(2);
  for (const width of [375, 768, 1440]) {
    await main.setViewportSize({ width, height: 900 });
    // Across 768 px the editor is made again, on the text: the comparison is asked for again.
    // The phone's bottom bar says that the other layout is there.
    await expect(main.getByText("Chat ferme", { exact: true }).filter({ visible: true })).toHaveCount(width < 768 ? 1 : 0);
    await expect.poll(async () => {
      if (!await sides.nth(1).isVisible()) {
        const compare = notice.getByRole("button", { name: "Confronta" });
        if (await compare.isVisible()) await compare.click({ timeout: 1_000 }).catch(() => {});
        return "gone";
      }
      const [a, b] = await Promise.all([0, 1].map((i) => sides.nth(i).boundingBox({ timeout: 1_000 }).catch(() => null)));
      if (!a || !b) return "gone";
      if (b.x + b.width > width + 1) return "outside";
      return b.y >= a.y + a.height - 1 ? "stacked" : "beside";
    }).toBe(width < 768 ? "stacked" : "beside");
    await shot(main, `compare-${width}`);
    if (process.env.SHOTS_DIR) {
      await main.emulateMedia({ colorScheme: "dark" });
      await expect(sides.nth(1)).toContainText("la mia riga");
      await shot(main, `compare-dark-${width}`);
      await main.emulateMedia({ colorScheme: "light" });
    }
  }
  await notice.getByRole("button", { name: "Torna al testo" }).click();
  await expect(main.getByTestId("unsaved-compare")).toHaveCount(0);
  await expect(editorOf(main)).toContainText("la mia riga");
  // A reload asks again: the choice is still open.
  await main.reload();
  await inProject(main, FILE_TAB).click({ timeout: 15_000 });
  await expect(notice).toHaveAttribute("data-kind", "conflict", { timeout: 15_000 });
  await notice.getByRole("button", { name: "Salva il mio testo" }).click();
  await expect.poll(() => readFileSync(FILE, "utf8")).toContain("la mia riga");
  await expect(notice).toHaveCount(0);
});

test("the window goes the moment after the last key, and the app quits: the text is there at the next start", async ({ context }) => {
  const main = await openMain(context);
  await showFile(main);
  await tearOff(main, FILE_TAB);
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(editorOf(torn)).toContainText("Prima riga", { timeout: 15_000 });
  await type(torn, "ultima riga prima di uscire");
  // Quit: no window is told anything.
  const again = await openWindow(context, "main");
  await torn.close();
  await main.close();
  await goToApp(again);
  const back = await openWindow(context, "space-1");
  await back.goto(`/?space=${encodeURIComponent(spaceId)}`);
  await expect(editorOf(back)).toContainText("ultima riga prima di uscire", { timeout: 15_000 });
  await expect(back.getByTestId("unsaved-notice")).toHaveAttribute("data-kind", "restored");
  await shot(back, "restored-1440");
});

for (const changed of [false, true]) test(`letters typed while the file is still being read stay${changed ? ", and a file changed meanwhile asks" : ""}`, async ({ context }) => {
  const main = await openMain(context);
  await showFile(main);
  await tearOff(main, FILE_TAB);
  // The new window draws the copy kept on the device, and its reading of the file is held.
  let answer = () => {};
  const held = new Promise<void>((go) => { answer = go; });
  await context.route(/\/api\/files\/content/, async (route) => { await held; await route.continue(); });
  const { page: torn } = await openAsked(context, main);
  await expect(editorOf(torn)).toContainText("Prima riga", { timeout: 15_000 });
  await editorOf(torn).click();
  await torn.keyboard.press("Meta+ArrowDown");
  await torn.keyboard.type("ulti");
  if (changed) writeFileSync(FILE, "scritta da un agente\n");
  const read = torn.waitForResponse(/\/api\/files\/content/);
  answer();
  await (await read).finished();
  await expect(editorOf(torn)).not.toHaveAttribute("aria-readonly", "true");
  await torn.keyboard.type("ma riga prima di uscire");
  await expect(editorOf(torn)).toContainText("Prima rigaultima riga prima di uscire");
  const notice = torn.getByTestId("unsaved-notice");
  if (changed) await expect(notice).toHaveAttribute("data-kind", "conflict");
  else await expect(notice).toHaveCount(0);
  expect(readFileSync(FILE, "utf8")).toBe(changed ? "scritta da un agente\n" : ON_DISK);
});

test("a file closed with its text unsaved gives it back when it opens again, until it is thrown away", async ({ context, request }) => {
  await withTwin(request);
  const main = await openMain(context);
  await showFile(main);
  await tearOff(main, FILE_TAB);
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(editorOf(torn)).toContainText("Prima riga", { timeout: 15_000 });
  await type(torn, "da non perdere");
  await torn.keyboard.press("Meta+w");
  // Its last tab stays drawn until the window is gone (WINDOW-10): what says it is closed is the window asking to be.
  await expect.poll(async () => (await calls(torn, "window_close_self")).length).toBeGreaterThan(0);
  await closeAsked(main, torn, spaceId);
  await inProject(main, TWIN_TAB).click();
  await expect(editorOf(main)).toContainText("da non perdere", { timeout: 15_000 });
  await main.getByTestId("unsaved-notice").getByRole("button", { name: "Scarta" }).click();
  await expect(editorOf(main)).not.toContainText("da non perdere");
  await main.reload();
  await inProject(main, TWIN_TAB).click({ timeout: 15_000 });
  await expect(editorOf(main)).toContainText("Prima riga", { timeout: 15_000 });
  await expect(editorOf(main)).not.toContainText("da non perdere");
});

test("two projects with a file of the same name: each keeps its own", async ({ context, request }) => {
  await seedProjectPane(request, SHOP);
  const main = await openMain(context);
  await showFile(main);
  await type(main, "per il sito");
  await main.getByTestId("project-toggle-bottega").click();
  await showFile(main, SHOP_TAB);
  await ready(main);
  await expect(editorOf(main)).not.toContainText("per il sito");
  await type(main, "per la bottega");
  await main.keyboard.press("Meta+s");
  await expect.poll(() => readFileSync(join(SHOP, NOTES), "utf8")).toContain("per la bottega");
  expect(readFileSync(FILE, "utf8")).toBe(ON_DISK);
  await main.reload();
  await main.getByTestId("project-toggle-sito-armonia").click({ timeout: 15_000 });
  await inProject(main, FILE_TAB).click({ timeout: 15_000 });
  await expect(editorOf(main)).toContainText("per il sito", { timeout: 15_000 });
});

test("a window made narrow, and wide again: the text is there at both widths", async ({ context }) => {
  const main = await openMain(context);
  await showFile(main);
  await type(main, "scritta larga");
  for (const width of [700, 1440]) {
    await main.setViewportSize({ width, height: 900 });
    await expect(editorOf(main)).toContainText("scritta larga", { timeout: 15_000 });
    await shot(main, `narrow-${width}`);
  }
  expect(readFileSync(FILE, "utf8")).toBe(ON_DISK);
});
