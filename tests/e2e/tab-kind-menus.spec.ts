/**
 * tab-kind-menus.spec.ts - each kind of tab offers its own gestures, once.
 *
 * The shape of the sheet is in `tab-sheet.spec.ts`; here is what is inside it
 * for a file, the Mac's files, a project, a chat and a terminal, and that every
 * gesture does what it says: on the disk, in the clipboard, in the layout. The
 * path of a file and of a folder is edited on the tab, as an address is.
 *
 * @covers TABSHEET-01 @covers TABSHEET-02 @covers TABSHEET-03
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import {
  createTerminalSession, createTopic, deleteTerminalSession, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectInnerPanes, seedProjectPane,
} from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { carryTerminals } from "./helpers/carry-terminals";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { appOnThisComputer, clearHome, forgetKey, openPage, seedHome } from "./helpers/home-files";
import { copied, recordClipboard } from "./helpers/recorded-clipboard";
import { boxOf, browserPane, photos, seedRow, tabsAt } from "./helpers/tab-address";
import { addressField, closeTabSheet, findInTabSheet, openSheetLevel, openTabSheet, tabSheet } from "./helpers/tab-sheet";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ storageState: tabsAt("top"), viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 120_000 });

const strip = (page: Page): Locator => tabSheet(page).getByTestId("tab-sheet-strip-gestures");
const pathInput = (page: Page): Locator => page.getByTestId("tab-path-input");
const spec = (id: string) => test.info().annotations.push({ type: "spec", description: id });

const LIST = "# Listino di primavera\n\n- Verdicchio 2024, 9 euro\n";
let root = "";
let cellar = "";
const topics: string[] = [];
const chat = async (request: APIRequestContext, name: string, projectPath?: string): Promise<string> => {
  const { id } = await createTopic(request, name, projectPath ? { projectPath } : undefined);
  topics.push(id);
  return id;
};

/** The wine cellar's folder as it was, for every test: some of them throw files away. */
function seedCellar(): void {
  rmSync(cellar, { recursive: true, force: true });
  mkdirSync(join(cellar, "listini"), { recursive: true });
  writeFileSync(join(cellar, "listini", "primavera.md"), LIST);
  writeFileSync(join(cellar, "listini", "estate.md"), "# Listino d'estate\n");
  writeFileSync(join(cellar, "contatti.md"), "# Contatti\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", cellar, "-c", "user.name=Prova", "-c", "user.email=prova@example.com", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "Listini");
}

test.beforeAll(async ({ request }) => {
  root = canonicalTmpDir("e2e-tab-kinds");
  cellar = join(root, "Cantina Rossi");
  seedCellar();
  mkdirSync(join(root, "Agriturismo"), { recursive: true });
  await chat(request, "Etichette del Verdicchio", cellar);
  await chat(request, "Camere di maggio", join(root, "Agriturismo"));
});
test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  for (const id of topics) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(root);
});
test.beforeEach(async ({ page }) => {
  seedCellar();
  await page.routeWebSocket(/\/ws\/browser\//, () => {});
  await page.addInitScript(() => { try { localStorage.removeItem("pane-store-v2"); } catch { /* about:blank has none */ } });
  await recordClipboard(page);
});

/** The project's window with one file of it in front, and the file's tab. */
async function openFile(page: Page, request: APIRequestContext, path: string): Promise<Locator> {
  await resetPaneStore(request, []);
  await resetProjectPanes(request, cellar);
  await seedProjectPane(request, cellar);
  await seedProjectInnerPanes(request, cellar, [{ id: "file:listino", type: "file", title: path.split("/").pop()!, filePath: join(cellar, path) }] as never);
  await goToApp(page);
  const tab = fileTab(page, path.split("/").pop()!);
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await tab.click();
  await page.keyboard.press("Escape");
  await expect(addressField(page)).toHaveCount(0);
  await expect(page.locator(".cm-content:visible").first()).toBeVisible({ timeout: 20_000 });
  return tab;
}
const fileTab = (page: Page, name: string): Locator => page.locator('[data-testid="project-window"] [role="tab"]').filter({ hasText: name }).first();

test("TABSHEET-02d: in the app a page has its zoom and its device under the icons, and two presses are two steps", async ({ page, request }) => {
  spec("TABSHEET-02");
  // The page is drawn by the desktop shell, whose answers are the only thing faked.
  await fakeTauriShell(page, () => (cmd: string) =>
    Promise.resolve(cmd.startsWith("browser_take_") || cmd === "browser_download_progress" ? [] : null));
  const front = browserPane("listino", "Listino", "https://cantina-rossi.test/listino");
  await seedRow(request, [front, browserPane("ordini", "Ordini", "https://cantina-rossi.test/ordini")]);
  await goToApp(page);
  const tab = page.locator(`[role="tab"][data-pane-id="${front.id}"]`).first();
  await expect(tab).toHaveAttribute("data-active", "true", { timeout: 30_000 });
  await openTabSheet(page, tab);
  const second = tabSheet(page).getByTestId("browser-tab-page");
  await expect(second).toBeVisible({ timeout: 15_000 });
  const [icons, controls] = [await boxOf(strip(page)), await boxOf(second)];
  expect(controls.y, "right under the icons").toBeGreaterThanOrEqual(icons.y + icons.height - 1);
  const zoom = second.getByTestId("browser-tab-zoom-reset");
  await expect(zoom).toHaveText("100%");
  await second.getByTestId("browser-tab-zoom-in").click();
  await expect(zoom).not.toHaveText("100%");
  const once = Number.parseInt((await zoom.innerText()), 10);
  await second.getByTestId("browser-tab-zoom-in").click();
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10), { message: "one step further" }).toBeGreaterThan(once);
  await expect(tabSheet(page), "a control leaves the sheet open").toBeVisible();
  await second.getByTestId("browser-tab-device-mobile").click();
  await expect(second.getByTestId("browser-tab-device-mobile")).toHaveAttribute("aria-pressed", "true");
  await expect(tabSheet(page)).toBeVisible();
  await photos(page, "menu-page");
});

test("TABSHEET-03l: in the app «Keep this tab separate» asks the shell for a store of its own", async ({ page, request }) => {
  spec("TABSHEET-03");
  await fakeTauriShell(page, () => (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "browser_keep_separate") {
      (window as unknown as { __kept: unknown[] }).__kept = [args.id];
      return Promise.resolve(true);
    }
    return Promise.resolve(cmd.startsWith("browser_take_") || cmd === "browser_download_progress" ? [] : null);
  });
  const front = browserPane("secondo", "Fornitore", "https://cantina-rossi.test/fornitore");
  await seedRow(request, [front]);
  await goToApp(page);
  const tab = page.locator(`[role="tab"][data-pane-id="${front.id}"]`).first();
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await openTabSheet(page, tab);
  const thisTab = await openSheetLevel(page, "this-tab");
  await thisTab.getByTestId("tab-sheet-keep-separate").click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __kept?: unknown[] }).__kept)).toEqual([front.id.slice("browser:".length)]);
  await expect(tabSheet(page)).toHaveCount(0);
});

test.describe("a file", () => {
  test("TABSHEET-03f: Save is lit only by unsaved text, and writes it on the disk", async ({ page, request }) => {
    spec("TABSHEET-03");
    const tab = await openFile(page, request, "listini/primavera.md");
    await openTabSheet(page, tab);
    await expect(tabSheet(page)).toHaveAttribute("data-pane-type", "file");
    const save = strip(page).getByTestId("tab-sheet-save");
    await expect(save).toBeDisabled();
    await expect(strip(page).getByTestId("tab-sheet-diff"), "the file is as git has it").toHaveCount(0);
    await expect(strip(page).getByTestId("tab-sheet-wrap")).toBeVisible();
    await expect(tabSheet(page).getByTestId("tab-sheet-trash")).toBeVisible();
    await photos(page, "menu-file");
    // Copy path: the whole one, and the sheet stays to say it was done.
    await strip(page).getByTestId("tab-sheet-copy-path").click();
    await expect.poll(() => copied(page)).toEqual([join(cellar, "listini/primavera.md")]);
    await closeTabSheet(page);

    await page.locator(".cm-content:visible").first().click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("- Rosso Conero 2023, 12 euro");
    await openTabSheet(page, tab);
    await expect(save, "there is text to save").toBeEnabled();
    await expect(tabSheet(page).getByTestId("tab-sheet-trash"), "unsaved text is not left behind").toHaveCount(0);
    expect(readFileSync(join(cellar, "listini/primavera.md"), "utf8"), "nothing written yet").toBe(LIST);
    await save.click();
    await expect(tabSheet(page)).toHaveCount(0);
    await expect.poll(() => readFileSync(join(cellar, "listini/primavera.md"), "utf8")).toBe(`${LIST}- Rosso Conero 2023, 12 euro`);

    // Saved, it is out again, and the file is one git sees changed.
    await openTabSheet(page, tab);
    await expect(save).toBeDisabled();
    const compare = strip(page).getByTestId("tab-sheet-diff");
    await expect(compare).toBeVisible({ timeout: 20_000 });
    await compare.click();
    await expect(page.locator(".cm-mergeView:visible").first(), "the two versions, side by side").toBeVisible({ timeout: 20_000 });
  });

  test("TABSHEET-03g: Duplicate opens the copy, the Trash takes the file and its tab", async ({ page, request }) => {
    spec("TABSHEET-03");
    const tab = await openFile(page, request, "listini/primavera.md");
    await openTabSheet(page, tab);
    await tabSheet(page).getByTestId("tab-sheet-duplicate").click();
    const copy = fileTab(page, "primavera copy.md");
    await expect(copy).toBeVisible({ timeout: 15_000 });
    expect(readFileSync(join(cellar, "listini/primavera copy.md"), "utf8")).toBe(LIST);

    await openTabSheet(page, copy);
    await tabSheet(page).getByTestId("tab-sheet-trash").click();
    await expect.poll(() => existsSync(join(cellar, "listini/primavera copy.md"))).toBe(false);
    await expect(copy, "its tab goes with it").toHaveCount(0);
    expect(existsSync(join(cellar, "listini/primavera.md")), "and only that file").toBe(true);
  });

  test("TABSHEET-01h: a click on the active tab edits the path, and Enter opens the other file", async ({ page, request }) => {
    spec("TABSHEET-01");
    const tab = await openFile(page, request, "listini/primavera.md");
    await tab.getByTestId("pane-tab-label").click();
    await expect(pathInput(page)).toBeFocused();
    await expect(pathInput(page), "from the project's folder").toHaveValue("listini/primavera.md");
    await expect(addressField(page)).toHaveCount(1);
    const rows = page.getByTestId("tab-address-suggestions").getByRole("option");
    await expect(rows, "untouched, the files beside it").toHaveCount(1);
    await expect(rows.first()).toContainText("estate.md");
    await expect(page.getByTestId("new-tab-keys"), "what Enter and Esc do, under the rows").toContainText("rimette com’era");
    await photos(page, "path-file");
    // Esc: nothing opened, and the focus is on the tab.
    await page.keyboard.press("Escape");
    await expect(addressField(page)).toHaveCount(0);
    await expect(tab).toBeFocused();

    // A part of a path finds the file wherever it is.
    await page.keyboard.press("Enter");
    await expect(pathInput(page)).toBeFocused();
    await page.keyboard.type("contat");
    await expect(rows.first()).toContainText("contatti.md");
    await expect(rows.first()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(addressField(page)).toHaveCount(0);
    await expect(fileTab(page, "contatti.md")).toHaveAttribute("data-active", "true", { timeout: 15_000 });
    await expect(page.locator(".cm-content:visible").first()).toContainText("Contatti");
  });
});

test.describe("the Mac's files", () => {
  test.beforeEach(() => { seedHome(); });
  test.afterEach(() => { forgetKey(); });
  test.afterAll(() => { clearHome(); });

  test("TABSHEET-01i: the tab says the folder, the field goes to another, and nothing repeats it below", async ({ page, request }) => {
    spec("TABSHEET-01");
    spec("TABSHEET-03");
    const home = seedHome();
    await appOnThisComputer(page, request, E2E_BASE);
    await resetPaneStore(request, []);
    await page.addInitScript((path) => { if (!localStorage.getItem("home-files:folder")) localStorage.setItem("home-files:folder", path); }, join(home, "Projects"));
    await goToApp(page);
    await openPage(page);
    await page.getByTestId("home-files-agree").click();
    const row = (name: string) => page.locator(`[data-testid="home-files-row"][data-name="${name}"]`);
    await expect(row("atelier")).toBeVisible({ timeout: 15_000 });
    const tab = page.locator('[role="tab"][data-pane-id="__home-files__"]').first();
    await expect(tab.getByTestId("pane-tab-label")).toHaveText("Projects");
    await expect(page.getByTestId("home-files-trail"), "no second path under the tab").toHaveCount(0);

    await tab.getByTestId("pane-tab-label").click();
    await expect(pathInput(page)).toHaveValue("Projects");
    const beside = page.getByTestId("tab-address-suggestions").getByRole("option");
    await expect(beside.filter({ hasText: "Documents" }), "untouched, the folders beside it").toHaveCount(1);
    await expect(beside.filter({ hasText: "Projects" }), "the open one says so").toContainText("aperta");
    await photos(page, "path-folder");
    await page.keyboard.type("Projects/atelier");
    await page.keyboard.press("Enter");
    await expect(row("README.md")).toBeVisible();
    await expect(tab.getByTestId("pane-tab-label")).toHaveText(/^Projects.atelier$/);

    // The menu acts on the folder in front.
    await openTabSheet(page, tab);
    for (const id of ["tab-sheet-new-file", "tab-sheet-new-folder", "tab-sheet-terminal-here", "tab-sheet-copy-path"]) await expect(strip(page).getByTestId(id), id).toBeVisible();
    await expect(tabSheet(page).getByTestId("tab-sheet-open-as-project")).toBeVisible();
    await photos(page, "menu-folder");
    await strip(page).getByTestId("tab-sheet-copy-path").click();
    await expect.poll(() => copied(page)).toEqual([join(home, "Projects/atelier")]);
    await expect(row(".env")).toBeVisible();
    await tabSheet(page).getByTestId("tab-sheet-system-files").click();
    await expect(row(".env"), "hidden with the other system files").toHaveCount(0);

    await openTabSheet(page, tab);
    await strip(page).getByTestId("tab-sheet-new-file").click();
    const name = page.getByTestId("home-files-rename");
    await expect(name, "born, and waiting for its name").toBeFocused();
    await name.fill("Ordini di argilla.txt");
    await name.press("Enter");
    await expect(row("Ordini di argilla.txt")).toBeVisible();
    await expect.poll(() => existsSync(join(home, "Projects/atelier/Ordini di argilla.txt"))).toBe(true);
  });
});

test.describe("a project", () => {
  const inside = (page: Page, prefix: string) => page.locator(`[data-testid="project-window"] [role="tab"][data-pane-id^="${prefix}"]`);

  async function openProject(page: Page, request: APIRequestContext): Promise<Locator> {
    await resetPaneStore(request, []);
    await resetProjectPanes(request, cellar);
    const id = await seedProjectPane(request, cellar);
    await goToApp(page);
    const tab = page.locator(`[role="tab"][data-pane-id="${id}"]`).first();
    await expect(tab).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 20_000 });
    return tab;
  }

  test("TABSHEET-03h: a new chat, a terminal and a web page open in the project", async ({ page, request }) => {
    spec("TABSHEET-03");
    const tab = await openProject(page, request);
    await openTabSheet(page, tab);
    await expect(tabSheet(page)).toHaveAttribute("data-pane-type", "project");
    for (const id of ["tab-sheet-new-chat", "tab-sheet-new-terminal", "tab-sheet-new-page", "tab-sheet-files", "tab-sheet-copy-path"]) await expect(strip(page).getByTestId(id), id).toBeVisible();
    for (const id of ["tab-sheet-board", "tab-sheet-git", "tab-sheet-processes"]) await expect(tabSheet(page).getByTestId(id), id).toBeVisible({ timeout: 15_000 });
    await expect(tabSheet(page).getByTestId("tab-sheet-git"), "the branch, without opening it").toContainText("main");
    await photos(page, "menu-project");

    await strip(page).getByTestId("tab-sheet-new-page").click();
    await expect(inside(page, "browser:")).toHaveCount(1, { timeout: 15_000 });
    await openTabSheet(page, tab);
    await strip(page).getByTestId("tab-sheet-new-chat").click();
    await expect(inside(page, "chat:")).toHaveCount(1, { timeout: 15_000 });
    await expect(page.getByTestId("project-window").getByTestId("chat-message-input").filter({ visible: true })).toBeVisible();
    await openTabSheet(page, tab);
    await strip(page).getByTestId("tab-sheet-new-terminal").click();
    await expect(inside(page, "terminal:")).toHaveCount(1, { timeout: 20_000 });
    const terminal = (await inside(page, "terminal:").getAttribute("data-pane-id"))!.slice("terminal:".length);
    const sessions = (await (await request.get(`${E2E_BASE}/api/terminal/sessions`)).json()) as Array<{ id: string; cwd: string }>;
    expect(sessions.find((s) => s.id === terminal)?.cwd, "in the project's folder").toBe(cellar);
    await deleteTerminalSession(request, terminal);
  });

  test("TABSHEET-01j: the name on the active project tab is the way to another project", async ({ page, request }) => {
    spec("TABSHEET-01");
    const tab = await openProject(page, request);
    await expect(tab).toHaveAttribute("data-active", "true");
    await tab.getByTestId("pane-tab-label").click();
    await expect(pathInput(page)).toBeFocused();
    await expect(pathInput(page)).toHaveValue("Cantina Rossi");
    await page.keyboard.type("Agritur");
    const first = page.getByTestId("tab-address-suggestions").getByRole("option").first();
    await expect(first).toContainText("Agriturismo");
    await photos(page, "path-project");
    await page.keyboard.press("Enter");
    await expect(addressField(page)).toHaveCount(0);
    await expect(page.locator('[role="tab"][data-pane-id^="project:"][data-active="true"]').first()).toContainText("Agriturismo", { timeout: 15_000 });
  });
});

test.describe("a chat, a terminal, and what every tab has", () => {
  test("TABSHEET-03i: a chat is renamed, pinned and linked from its icons, and «Move» takes it into a project", async ({ page, request }) => {
    spec("TABSHEET-03");
    const id = await chat(request, "Etichette per la fiera");
    await resetPaneStore(request, [id]);
    await goToApp(page);
    const tab = page.locator(`[role="tab"][data-pane-id="${id}"]`).first();
    await expect(tab).toBeVisible({ timeout: 30_000 });

    await openTabSheet(page, tab);
    await photos(page, "menu-chat");
    await strip(page).getByTestId("tab-sheet-copy-link").click();
    await expect.poll(() => copied(page)).toEqual([expect.stringContaining(id)]);
    await closeTabSheet(page);

    await openTabSheet(page, tab);
    const pin = strip(page).getByTestId("tab-menu-pin-tab");
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    await pin.click();
    await openTabSheet(page, tab);
    await expect(pin, "the icon says it is pinned").toHaveAttribute("aria-pressed", "true");
    await pin.click();

    await openTabSheet(page, tab);
    await strip(page).getByTestId("tab-sheet-rename").click();
    const field = tab.getByTestId("rename-field");
    await expect(field).toBeFocused();
    await field.fill("Etichette per Vinitaly");
    await field.press("Enter");
    await expect(tab).toContainText("Etichette per Vinitaly");

    await openTabSheet(page, tab);
    const move = await openSheetLevel(page, "move-chat");
    await expect(move.getByTestId("chat-move-menu")).toBeVisible();
    await photos(page, "menu-chat-move");
    await move.getByRole("menuitem", { name: "Cantina Rossi", exact: true }).click();
    await expect(tabSheet(page)).toHaveCount(0);
    await expect.poll(async () => ((await (await request.get(`${E2E_BASE}/api/topics/${id}`)).json()) as { topic: { projectPath?: string } }).topic.projectPath).toBe(cellar);
  });

  test("TABSHEET-03j: a terminal hands its output to the clipboard", async ({ page, request, browserName }) => {
    spec("TABSHEET-03");
    if (browserName === "webkit") await carryTerminals(page);
    const session = await createTerminalSession(request, { cwd: cellar, name: "Magazzino" });
    try {
      await resetPaneStore(request, [`terminal:${session.id}`]);
      await goToApp(page);
      const tab = page.locator(`[role="tab"][data-pane-id="terminal:${session.id}"]`).first();
      await expect(tab).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(".xterm-rows > div").first()).toBeVisible({ timeout: 20_000 });
      await page.locator(".xterm-helper-textarea").first().focus();
      // The prompt says the shop's folder, not the scratch path it lives in.
      await page.keyboard.type("PS1='Cantina Rossi $ '; clear");
      await page.keyboard.press("Enter");
      await page.keyboard.type("echo bottiglie contate: $((64 + 64))");
      await page.keyboard.press("Enter");
      await expect(page.locator(".xterm-rows").first()).toContainText("bottiglie contate: 128", { timeout: 15_000 });
      await openTabSheet(page, tab);
      for (const id of ["tab-sheet-reload-session", "tab-sheet-rename", "tab-menu-pin-tab"]) await expect(strip(page).getByTestId(id), id).toBeVisible();
      await strip(page).getByTestId("tab-sheet-copy-output").click();
      await expect.poll(async () => (await copied(page)).join("\n")).toContain("bottiglie contate: 128");
      await expect(tabSheet(page), "a copy leaves the sheet open").toBeVisible();
      await photos(page, "menu-terminal");
    } finally {
      await deleteTerminalSession(request, session.id);
    }
  });

  for (const [side, before] of [["left", true], ["right", false], ["up", true], ["down", false]] as const) {
    test(`TABSHEET-03k: «This tab» puts the pane ${side} of the others`, async ({ page, request }) => {
      spec("TABSHEET-03");
      const [stays, goes] = [await chat(request, "Vendemmia"), await chat(request, "Botti nuove")];
      await resetPaneStore(request, [stays, goes]);
      await goToApp(page);
      const tab = page.locator(`[role="tab"][data-pane-id="${goes}"]`).first();
      const other = page.locator(`[role="tab"][data-pane-id="${stays}"]`).first();
      await expect(tab).toBeVisible({ timeout: 30_000 });
      await openTabSheet(page, tab);
      const thisTab = await openSheetLevel(page, "this-tab");
      const sides = thisTab.getByTestId("tab-sheet-strip-split").getByRole("menuitem");
      await expect(sides).toHaveCount(4);
      if (side === "left") await photos(page, "menu-this-tab");
      await thisTab.getByTestId(`tab-sheet-split-${side}`).click();
      await expect(tabSheet(page)).toHaveCount(0);
      const axis = side === "left" || side === "right" ? "x" : "y";
      await expect.poll(async () => {
        const [moved, still] = [await boxOf(tab), await boxOf(other)];
        const gap = moved[axis] - still[axis];
        return Math.abs(gap) < 200 ? "together" : gap < 0;
      }, { message: `the pane is ${side}` }).toBe(before);
    });
  }

  test("TABSHEET-02c: the arrows walk inside the strip, and down leaves it in one step", async ({ page, request }) => {
    spec("TABSHEET-02");
    const id = await chat(request, "Potatura di gennaio");
    await resetPaneStore(request, [id, await chat(request, "Trattore")]);
    await goToApp(page);
    const tab = page.locator(`[role="tab"][data-pane-id="${id}"]`).first();
    await expect(tab).toBeVisible({ timeout: 30_000 });
    // The chat is drawn: its search is a row of the sheet only from then on.
    await expect(page.getByTestId("chat-message-input").filter({ visible: true })).toBeVisible({ timeout: 20_000 });
    // Away from where the sheet opens: this is about the keyboard alone.
    await page.mouse.move(2, 890);
    await tab.focus();
    await page.keyboard.press("Shift+F10");
    await expect(tabSheet(page)).toBeVisible();
    const icon = (testId: string) => strip(page).getByTestId(testId);
    await expect(icon("tab-sheet-rename")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(icon("tab-menu-pin-tab")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(icon("tab-sheet-rename")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(icon("tab-sheet-copy-link"), "round to the last one").toBeFocused();
    // From any icon, down is the first row under the strip...
    const rows = page.locator('[data-testid="tab-sheet-commands"] > [role="menuitem"]');
    await page.keyboard.press("ArrowDown");
    await expect(rows.first()).toBeFocused();
    // ...and up is the strip again, by its first icon; up once more, the end.
    await page.keyboard.press("ArrowUp");
    await expect(icon("tab-sheet-rename")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(rows.last()).toBeFocused();
    // Every icon has a name, and nothing about layout is out of «This tab».
    const unnamed = await strip(page).getByRole("menuitem").evaluateAll((all) => all.filter((el) => !el.getAttribute("aria-label") || !el.getAttribute("title")).length);
    expect(unnamed).toBe(0);
    await expect(tabSheet(page).getByTestId("tab-sheet-split-right")).toHaveCount(0);
    expect(await findInTabSheet(page, "tab-sheet-split-right"), "it is inside «This tab»").not.toBeNull();
  });
});
