/**
 * THE TITLE OF A WINDOW: all the room it has, where you are before the name, and
 * the name renamed where it is written. Tabs at the side, the default.
 *
 * TITLE_SHOTS names the folder that receives the shots of every width.
 */
import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { archiveTopic, createTopic, deleteTopic, fetchTopic, patchTopic, resetPaneStore, seedProjectInnerChats, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { openTabSheet, revealInTabSheet } from "./helpers/tab-sheet";
import { projectRow } from "./helpers/project-row";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
const settings = (more: object = {}) => ({ cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side", ...more }) }] }] });
test.use({ storageState: settings(), viewport: { width: 1440, height: 900 } });

const NAMES = {
  short: "Resto",
  medium: "Rimborsi dei clienti di dicembre in ritardo",
  long: "Confronto fra i preventivi dei tre fornitori per il nuovo magazzino di Bari, con tempi di consegna, garanzie e penali",
} as const;
const WIDTHS = [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const;
const SHOTS = process.env.TITLE_SHOTS;

const titleTab = (page: Page) => page.locator('[data-testid="cell-title-tab"] [role="tab"]');
const titleLabel = (page: Page) => titleTab(page).getByTestId("pane-tab-label");
const crumb = (page: Page) => page.getByTestId("cell-title-crumb");
const menu = (page: Page) => page.getByTestId("breadcrumb-menu");
const choice = (page: Page, name: string) => menu(page).getByTestId("breadcrumb-choice").filter({ hasText: name });
const cut = (label: Locator) => label.evaluate((el) => el.scrollWidth - el.clientWidth);

async function openTitle(page: Page, name: string): Promise<void> {
  await page.goto("/?windowChrome=mac");
  await expect(titleLabel(page)).toHaveText(name, { timeout: 20_000 });
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

test.describe("the window's title", () => {
  test.describe.configure({ timeout: 90_000 });
  const made: string[] = [];
  let project = "";
  let other = "";
  const inside: Record<string, string> = {};
  const alone: Record<string, string> = {};

  const chat = async (request: APIRequestContext, name: string, projectPath?: string) => {
    const t = await createTopic(request, name, { projectPath, provider: "claude-code" });
    made.push(t.id);
    return t.id;
  };

  test.beforeAll(async ({ request }) => {
    const root = canonicalTmpDir("e2e-window-title");
    project = join(root, "sito-armonia");
    other = join(root, "magazzino");
    mkdirSync(join(project, "pagine", "listini"), { recursive: true });
    mkdirSync(other, { recursive: true });
    for (const f of ["contatti.html", "prezzi.html"]) writeFileSync(join(project, "pagine", f), `<h1>${f}</h1>\n`);
    writeFileSync(join(project, "pagine", "listini", "primavera.html"), "<h1>Listino di primavera</h1>\n");
    for (const [k, name] of Object.entries(NAMES)) {
      alone[k] = await chat(request, name);
      inside[k] = await chat(request, name, project);
    }
    await chat(request, "Scaffali e corridoi", other);
  });
  test.afterAll(async ({ request }) => {
    await resetPaneStore(request, []);
    for (const id of made) await deleteTopic(request, id).catch(() => {});
    if (project) removeTmpDir(join(project, ".."));
  });

  const inProject = async (request: APIRequestContext, ids: string[]) => {
    await resetPaneStore(request, []);
    await seedProjectPane(request, project);
    await seedProjectInnerChats(request, project, ids);
  };

  for (const where of ["fuori", "dentro"] as const) {
    for (const key of ["short", "medium", "long"] as const) {
      const place = where === "dentro" ? "inside a project" : "outside a project";
      test(`LAYOUT-TITLE-01: a ${key} title ${place} takes its name's width up to the commands`, async ({ page, request }) => {
        test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-01" });
        const crumbs = where === "dentro" ? 1 : 0;
        if (where === "dentro") await inProject(request, [inside[key]]);
        else await resetPaneStore(request, [alone[key]]);
        // The widest first: the phone opens on its list.
        for (const [width, height] of [...WIDTHS].reverse()) {
          await page.setViewportSize({ width, height });
          await page.goto("/?windowChrome=mac");
          if (width < 768) {
            const row = page.locator('[data-sidebar][data-drawer="open"]').getByText(NAMES[key], { exact: true }).first();
            const title = page.getByTestId("mobile-pane-title-text");
            await expect(row.or(title).first()).toBeVisible({ timeout: 20_000 });
            if (await row.isVisible()) await row.click();
            await expect(title).toHaveText(NAMES[key], { timeout: 10_000 });
          } else {
            await expect(titleLabel(page)).toHaveText(NAMES[key], { timeout: 20_000 });
            expect(Math.round((await titleTab(page).boundingBox())!.height), "the tab's height never changes").toBe(34);
            // The commands follow the title only where the row has some: outside a
            // project and a split it has none (PLUS-01), and the title stops one
            // step (6) before the window's edge.
            const free = await page.getByTestId("cell-title-row").evaluate((row) => {
              const tab = row.querySelector('[data-testid="cell-title-tab"] [role="tab"]')!;
              const last = row.lastElementChild!;
              const end = last.contains(tab) ? row.getBoundingClientRect().right - 6 : last.getBoundingClientRect().left;
              return end - tab.getBoundingClientRect().right;
            });
            expect(free, "the title stops before the commands").toBeGreaterThanOrEqual(-0.5);
            // Either the whole name is on screen or there was no room left for it.
            if ((await cut(titleLabel(page))) > 1) expect(free, `${width}: cut with room to spare`).toBeLessThan(8);
          }
          await expect(crumb(page)).toHaveCount(crumbs);
          await shot(page, `${where}-${key}-${width}`);
        }
      });
    }
  }

  test("LAYOUT-TITLE-01b: with two panels side by side the pieces on the left give way first", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-01" });
    await resetPaneStore(request, [alone.medium]);
    await seedProjectPane(request, project);
    await seedProjectInnerChats(request, project, [inside.long]);
    await openTitle(page, NAMES.medium);
    await projectRow(page, "sito-armonia").click();
    await expect(titleLabel(page)).toHaveText(NAMES.long, { timeout: 10_000 });
    await page.locator(`[role="treeitem"][aria-label="${NAMES.medium}"]`).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
    await page.getByRole("menuitem", { name: /^(Apri a destra|Open on the right)$/ }).click();
    await expect(titleTab(page)).toHaveCount(2, { timeout: 10_000 });
    for (const [width, height] of WIDTHS.slice(1)) {
      await page.setViewportSize({ width, height });
      await expect(titleLabel(page).filter({ hasText: NAMES.long })).toBeVisible();
      await shot(page, `affiancati-${width}`);
      const inTheProject = titleLabel(page).filter({ hasText: NAMES.long });
      if ((await cut(inTheProject)) > 1) {
        // Down to its icon, and gone in a cell with no room for a letter of the name.
        const w = (await crumb(page).boundingBox())?.width ?? 0;
        expect(w, "the project gives way before the name is cut").toBeLessThanOrEqual(33);
        const label = await inTheProject.evaluate((el) => el.clientWidth);
        expect(label, "a few letters are always readable").toBeGreaterThanOrEqual(50);
      }
    }
  });

  test("LAYOUT-TITLE-02: each piece leads somewhere or shows what stands beside it", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-02" });
    await inProject(request, [inside.medium, inside.short]);
    await page.goto("/?windowChrome=mac");
    await expect(titleTab(page)).toHaveCount(1, { timeout: 20_000 });
    // Until the topics list answers the title is the placeholder.
    await expect(titleLabel(page)).toHaveText(new RegExp(`^(${NAMES.short}|${NAMES.medium})$`), { timeout: 20_000 });
    const before = (await titleLabel(page).textContent())!;
    const next = before === NAMES.short ? NAMES.medium : NAMES.short;
    // The chevron before the chat: the project's chats, the one in front marked.
    await page.getByTestId("title-trail").getByTestId("breadcrumb-door").click();
    await expect(choice(page, before)).toHaveAttribute("aria-checked", "true");
    await shot(page, "menu-fratelli-1440");
    await choice(page, next).click();
    await expect(menu(page)).toHaveCount(0);
    await expect(titleLabel(page)).toHaveText(next, { timeout: 10_000 });
    // The project: the other projects.
    await crumb(page).locator('[role="tab"]').click();
    await expect(choice(page, "sito-armonia")).toHaveAttribute("aria-checked", "true");
    await expect(choice(page, "magazzino")).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    // Its own commands are still one right click away.
    await crumb(page).locator('[role="tab"]').click({ button: "right" });
    await expect(page.getByTestId("tab-sheet")).toHaveAttribute("data-pane-type", "project");
  });

  test("LAYOUT-TITLE-02g: in the app's window, with the column away, the trail starts after the lights and the button", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-02" });
    await inProject(request, [inside.long]);
    await openTitle(page, NAMES.long);
    await page.keyboard.press("Meta+b");
    const reopen = page.getByTestId("sidebar-reopen");
    await expect(reopen).toBeVisible();
    await expect.poll(async () => {
      const [button, piece] = await Promise.all([reopen.boundingBox(), crumb(page).boundingBox()]);
      return button!.x > 64 && piece!.x >= button!.x + button!.width;
    }, { message: "lights, button, project" }).toBe(true);
    await expect(titleLabel(page)).toHaveText(NAMES.long);
    await shot(page, "colonna-chiusa-1440");
  });

  test("LAYOUT-TITLE-02b: a file says every folder of its path, and each folder shows its neighbours", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-02" });
    await inProject(request, [inside.short]);
    await openTitle(page, NAMES.short);
    await page.evaluate(({ path, owner }) => window.dispatchEvent(new CustomEvent("open-file", { detail: { path, topicId: owner } })),
      { path: join(project, "pagine", "prezzi.html"), owner: `project:${encodeURIComponent(project)}` });
    await expect(titleLabel(page)).toHaveText("prezzi.html", { timeout: 10_000 });
    const trail = page.getByTestId("title-trail");
    await expect(trail.getByTestId("breadcrumb-segment")).toHaveText("pagine");
    await trail.getByTestId("breadcrumb-door").last().click();
    await choice(page, "contatti.html").click();
    await expect(titleLabel(page)).toHaveText("contatti.html", { timeout: 10_000 });
    await shot(page, "file-1440");
    // Deeper, the path is said whole: every folder is a piece, with a menu of its own.
    await page.evaluate(({ path, owner }) => window.dispatchEvent(new CustomEvent("open-file", { detail: { path, topicId: owner } })),
      { path: join(project, "pagine", "listini", "primavera.html"), owner: `project:${encodeURIComponent(project)}` });
    await expect(titleLabel(page)).toHaveText("primavera.html", { timeout: 10_000 });
    await expect(trail.getByTestId("breadcrumb-segment")).toHaveText(["pagine", "listini"]);
    await trail.getByTestId("breadcrumb-segment").filter({ hasText: "listini" }).click();
    await expect(choice(page, "contatti.html"), "beside the folder, what is in the folder above").toBeVisible();
  });

  test("LAYOUT-TITLE-02c: a chat under another one names it, and the name leads back", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-02" });
    const mother = await chat(request, "Sito nuovo del cantiere");
    const child = await chat(request, "Testi della pagina contatti");
    const twin = await chat(request, "Foto della pagina lavori");
    for (const id of [child, twin]) {
      const moved = await request.post(`${E2E_BASE}/api/topics/${id}/move`, { data: { parent: mother }, headers: { "X-Topics-Action-Origin": "interface" } });
      expect(moved.ok(), await moved.text()).toBe(true);
    }
    await resetPaneStore(request, [child]);
    await openTitle(page, "Testi della pagina contatti");
    const trail = page.getByTestId("title-trail");
    await expect(trail.getByTestId("breadcrumb-segment")).toHaveText("Sito nuovo del cantiere");
    // Cut for room, it is read whole under the pointer.
    await expect(trail.getByTestId("breadcrumb-segment")).toHaveAttribute("title", "Sito nuovo del cantiere");
    await trail.getByTestId("breadcrumb-door").click();
    await expect(menu(page).getByTestId("breadcrumb-choice")).toHaveCount(2);
    await shot(page, "sottoagente-1440");
    await choice(page, "Foto della pagina lavori").click();
    await expect(titleLabel(page)).toHaveText("Foto della pagina lavori", { timeout: 10_000 });
    await trail.getByTestId("breadcrumb-segment").click();
    await expect(titleLabel(page)).toHaveText("Sito nuovo del cantiere", { timeout: 10_000 });
    await expect(trail).toHaveCount(0);
  });

  /** Two cells side by side, and the window as wide as it takes for the one of the child to be `width`. */
  const beside = async (page: Page, mine: Locator, width: number) => {
    const row = page.locator('[data-command-row="title"]').filter({ has: mine }).last();
    for (let i = 0; i < 4; i++) {
      const off = width - (await row.evaluate((el) => el.closest("[data-split-card]")?.getBoundingClientRect().width ?? el.parentElement!.getBoundingClientRect().width));
      if (Math.abs(off) < 1) break;
      const now = page.viewportSize()!;
      await page.setViewportSize({ width: Math.round(now.width + off * 2), height: 900 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
    return row;
  };

  for (const [length, motherName, childName] of [
    ["long", "Sviluppo del gioco: eroe e tigre", "Giocatore che cavalca la tigre fino al villaggio"],
    ["short", "Gioco", "Cavalcata"],
  ] as const) for (const [where, colorScheme] of [["outside", "dark"], ["outside", "light"], ["inside", "dark"], ["inside", "light"]] as const) {
    test(`LAYOUT-TITLE-02h: in a narrow cell the chat is the last to give way, ${length} names ${where} a project, ${colorScheme}`, async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-02" });
      await page.emulateMedia({ colorScheme });
      const home = where === "inside" ? project : undefined;
      const mother = await chat(request, motherName, home);
      const child = await chat(request, childName, home);
      const moved = await request.post(`${E2E_BASE}/api/topics/${child}/move`, { data: { parent: mother }, headers: { "X-Topics-Action-Origin": "interface" } });
      expect(moved.ok(), await moved.text()).toBe(true);
      if (home) await inProject(request, [child, inside.short]);
      else await resetPaneStore(request, [child, alone.short]);
      await page.goto(`/topic/${child}?windowChrome=mac`);
      await expect(titleLabel(page)).toHaveText(childName, { timeout: 20_000 });
      await page.locator(`[role="treeitem"][aria-label="${NAMES.short}"]`).first().click({ button: "right" });
      await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
      await page.getByRole("menuitem", { name: /^(Apri a destra|Open on the right)$/ }).click();
      // Inside, the project keeps its own title above the two cells.
      await expect(titleTab(page)).toHaveCount(home ? 3 : 2, { timeout: 10_000 });
      const mine = titleLabel(page).filter({ hasText: childName });
      for (const width of [720, 420, 320, 300, 270]) {
        const row = await beside(page, mine, width);
        await shot(page, `figlia-${length}-${where}-${colorScheme}-${width}`);
        const seen = await mine.evaluate((el) => {
          const text = el.textContent!;
          const box = el.getBoundingClientRect();
          const clip = el.closest('[data-tab-list]')!.getBoundingClientRect();
          // Measured with its font: WebKit ends the boxes of cut letters at the dots, and they would all count.
          const pen = document.createElement("canvas").getContext("2d")!;
          const { fontStyle, fontWeight, fontSize, fontFamily, textOverflow: dots } = getComputedStyle(el);
          pen.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
          const room = Math.min(box.right, clip.right) - box.left;
          let letters = el.scrollWidth - el.clientWidth <= 1 && box.right <= clip.right + 0.5 ? text.length : 0;
          if (!letters) while (letters < text.length && pen.measureText(`${text.slice(0, letters + 1)}…`).width <= room) letters++;
          return { letters, all: text.length, outside: box.right - clip.right, dots };
        });
        const of = `${width}: ${JSON.stringify(seen)}`;
        expect(seen.letters, of).toBeGreaterThanOrEqual(Math.min(seen.all, 12));
        expect(seen.outside, `never cut short of its dots, ${of}`).toBeLessThanOrEqual(0.5);
        expect(seen.dots).toBe("ellipsis");
        const above = row.getByTestId("breadcrumb-segment").filter({ visible: true });
        await expect(above, "one way to the chat above, its name whole under the pointer").toHaveCount(1);
        await expect(above).toHaveAttribute("title", motherName);
        const [a, t] = await Promise.all([above.boundingBox(), mine.boundingBox()]);
        expect(a!.x + a!.width, `nothing on top of the name, ${width}`).toBeLessThanOrEqual(t!.x + 0.5);
        // The name is cut only once the mother is down to a few letters, or to the arrow.
        if (seen.letters < seen.all) expect(a!.width, of).toBeLessThanOrEqual(41);
        await expect(row.getByTestId("title-back").filter({ visible: true })).toHaveCount(width <= 320 ? 1 : 0);
      }
      await page.getByTestId("title-back").filter({ visible: true }).getByRole("button").click();
      await expect(titleLabel(page).filter({ hasText: motherName })).toHaveCount(1, { timeout: 10_000 });
    });
  }

  test("LAYOUT-TITLE-03: a double click renames in place; Esc puts the name back, Enter saves", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-03" });
    const id = await chat(request, "Fatture del mese di novembre");
    await resetPaneStore(request, [id]);
    await openTitle(page, "Fatture del mese di novembre");
    await titleTab(page).dblclick();
    const field = titleTab(page).getByTestId("rename-field");
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("Fatture del mese di novembre");
    await shot(page, "rinomina-1440");
    await field.fill("Altro");
    await field.press("Escape");
    await expect(field).toHaveCount(0);
    await expect(titleLabel(page)).toHaveText("Fatture del mese di novembre");
    // Pinned by the gesture, so no longer in italics: measured from here.
    const width = (await titleTab(page).boundingBox())!.width;
    await titleTab(page).dblclick();
    expect(Math.abs((await titleTab(page).boundingBox())!.width - width), "nothing moves as the field opens").toBeLessThanOrEqual(1);
    await field.fill("Fatture del mese di dicembre");
    await field.press("Enter");
    await expect(titleLabel(page)).toHaveText("Fatture del mese di dicembre");
    await expect.poll(async () => (await fetchTopic(request, id))?.name).toBe("Fatture del mese di dicembre");
  });

  test("LAYOUT-TITLE-03c: the field grows with the text up to the commands, and nothing else moves", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-03" });
    const id = await chat(request, "Foto dei lavori", project);
    await inProject(request, [id]);
    await openTitle(page, "Foto dei lavori");
    await expect(page.getByTestId("title-project-tools").getByTestId("project-card")).toBeVisible({ timeout: 20_000 });
    const around = async () => {
      const [level, tools] = await Promise.all([crumb(page).boundingBox(), page.getByTestId("title-project-tools").boundingBox()]);
      return [level!.x, level!.width, tools!.x, tools!.width].map(Math.round);
    };
    const field = titleTab(page).getByTestId("rename-field");
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 900 });
      await titleTab(page).dblclick();
      await expect(field).toBeFocused();
      const before = await around();
      await field.fill("Foto del cantiere di Bari per il sito nuovo, prima e dopo ora");
      if (width === 1440) {
        expect(await cut(field), "sixty letters are all on screen").toBeLessThanOrEqual(1);
        await shot(page, "rinomina-60-1440");
      }
      await field.fill(NAMES.long.repeat(2));
      const [tab, tools] = await Promise.all([titleTab(page).boundingBox(), page.getByTestId("title-project-tools").boundingBox()]);
      const gap = tools!.x - (tab!.x + tab!.width);
      expect(gap, "it stops one step before the commands").toBeGreaterThanOrEqual(5);
      // A name stops at 120 letters: on the wide window they fit with room to spare.
      if (width === 900) expect(gap, "and takes all the room there is").toBeLessThan(9);
      expect(await around(), "the project and the commands stay where they were").toEqual(before);
      await field.press("Escape");
      await expect(field).toHaveCount(0);
    }
  });

  test("LAYOUT-TITLE-01c: on the phone the title stands one step from the button before it", async ({ browser, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-01" });
    const id = await chat(request, "Foto del cantiere di Bari per il sito nuovo, prima e dopo ora");
    await resetPaneStore(request, [id]);
    const ctx = await browser.newContext({ baseURL: E2E_BASE, viewport: { width: 375, height: 812 }, hasTouch: true, storageState: settings() });
    try {
      const page = await ctx.newPage();
      await page.goto("/?windowChrome=mac");
      // The phone opens on its list.
      await page.locator('[data-sidebar][data-drawer="open"]').getByText(/^Foto del cantiere di Bari/).first().tap({ timeout: 20_000 });
      const title = page.getByTestId("mobile-pane-title-text");
      await expect(title).toBeVisible({ timeout: 20_000 });
      // The one before the title is the back arrow: it stands after the column's button.
      const toggle = (await page.getByTestId("nav-back").filter({ visible: true }).boundingBox())!;
      expect(Math.round((await title.boundingBox())!.x - (toggle.x + toggle.width)), "the arrow's own box is the step: 2 px more and the name begins").toBe(2);
      await shot(page, "telefono-60-375");
      await openTabSheet(page, page.getByTestId("mobile-pane-title"));
      // Sixty letters are all there, on two lines: the sheet does not say them again.
      // A name that is cut it says whole (`breadcrumb-file-name-visible.spec.ts`).
      expect(await title.evaluate((el) => el.scrollHeight - el.clientHeight), "the title is read whole").toBeLessThanOrEqual(1);
      await expect(page.getByTestId("tab-sheet-title")).toHaveCount(0);
      await (await revealInTabSheet(page, "tab-sheet-rename")).click();
      const field = page.getByTestId("rename-field");
      await expect(field).toBeFocused();
      const box = (await field.boundingBox())!;
      expect(box.x, "the field starts where the name did").toBeGreaterThanOrEqual(toggle.x + toggle.width + 1);
      expect(box.width, "and takes the row the arrow leaves").toBeGreaterThan(220);
      await shot(page, "rinomina-60-375");
    } finally {
      await ctx.close();
    }
  });

  test("LAYOUT-TITLE-03d: changing chat from the keyboard saves a half-typed name and closes the field, in the title and in the column", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-03" });
    const id = await chat(request, "Preventivi da rivedere");
    const next = await chat(request, "Ordini di gennaio");
    await resetPaneStore(request, [id, next]);
    await page.goto(`/topic/${id}?windowChrome=mac`);
    await expect(titleLabel(page)).toHaveText("Preventivi da rivedere", { timeout: 20_000 });
    const field = page.getByTestId("rename-field");
    const composer = page.getByTestId("chat-message-input").locator("visible=true").first();

    await titleTab(page).dblclick();
    await expect(field).toBeFocused();
    await field.fill("Preventivi del magaz");
    await page.keyboard.press("Control+Tab");
    await expect(titleLabel(page)).toHaveText("Ordini di gennaio");
    await expect.poll(async () => (await fetchTopic(request, id))?.name).toBe("Preventivi del magaz");
    await page.keyboard.press("Control+Tab");
    await expect(titleLabel(page)).toHaveText("Preventivi del magaz");
    await expect(field, "the field does not open again by itself").toHaveCount(0);
    await expect(composer, "what is typed next is a message").toBeFocused();

    // The row of the column stays on screen while the chat changes.
    const row = page.locator("[data-sidebar]").getByRole("treeitem", { name: /Preventivi del magaz/ }).or(page.locator(`[data-sidebar] [data-topic-id="${id}"]`)).first();
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: /Rinomina/ }).click();
    await expect(field).toBeFocused();
    await field.fill("Preventivi del magazzino");
    await page.keyboard.press("Control+Tab");
    await expect(titleLabel(page)).toHaveText("Ordini di gennaio");
    await expect(field).toHaveCount(0);
    await expect.poll(async () => (await fetchTopic(request, id))?.name).toBe("Preventivi del magazzino");
    await expect(composer).toBeFocused();
  });

  test("LAYOUT-TITLE-03e: an untouched field never takes back the name the AI gave meanwhile", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-03" });
    test.info().annotations.push({ type: "spec", description: "CHAT-NAME-01" });
    const id = await chat(request, "New Chat");
    const next = await chat(request, "Ordini di gennaio");
    await resetPaneStore(request, [id, next]);
    await page.goto(`/topic/${id}?windowChrome=mac`);
    await expect(titleLabel(page)).toHaveText("Nuova chat", { timeout: 20_000 });
    const field = page.getByTestId("rename-field");
    const column = page.locator("[data-sidebar]");
    const saves: string[] = [];
    page.on("request", (sent) => {
      if (sent.method() === "PATCH" && sent.url().includes(`/api/topics/${id}`) && sent.postData()?.includes('"name"')) saves.push(sent.postData()!);
    });
    for (const [name, leave] of [
      ["Rimborsi di dicembre", () => page.getByTestId("chat-message-input").locator("visible=true").first().click()],
      ["Rimborsi dei clienti", () => page.keyboard.press("Control+Tab")],
    ] as const) {
      await titleTab(page).dblclick();
      await expect(field).toBeFocused();
      await patchTopic(request, id, { name, nameSource: "auto" });
      await expect(column.getByText(name, { exact: true }).first()).toBeVisible();
      await leave();
      await expect(field).toHaveCount(0);
      // A save leaves with the gesture, before the field is gone.
      expect(saves, "the page saved a name nobody typed").toEqual([]);
      expect(await fetchTopic(request, id)).toMatchObject({ name, nameSource: "auto" });
    }
  });

  test("LAYOUT-TITLE-03f: a chat archived elsewhere while its name is being typed keeps the name and stays archived", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-03" });
    const id = await chat(request, "Volantino della fiera");
    const next = await chat(request, "Ordini di febbraio");
    await resetPaneStore(request, [next, id]);
    await page.goto(`/topic/${next}?windowChrome=mac`);
    await expect(titleLabel(page)).toHaveText("Ordini di febbraio", { timeout: 20_000 });
    await page.locator("[data-sidebar]").getByText("Volantino della fiera", { exact: true }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: /Rinomina/ }).click();
    const field = page.getByTestId("rename-field");
    await expect(field).toBeFocused();
    await field.fill("Volantino di marzo");
    await archiveTopic(request, id);
    await expect(field).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => fetchTopic(request, id)).toMatchObject({ name: "Volantino di marzo", archived: true });
  });

  test("LAYOUT-TITLE-03b: Rename in the title's sheet opens the same field", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-03" });
    await resetPaneStore(request, [alone.medium]);
    await openTitle(page, NAMES.medium);
    await titleTab(page).click({ button: "right" });
    await page.getByTestId("tab-sheet-strip-gestures").getByTestId("tab-sheet-rename").click();
    await expect(page.getByTestId("tab-sheet")).toHaveCount(0);
    await expect(titleTab(page).getByTestId("rename-field")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(titleLabel(page)).toHaveText(NAMES.medium);
  });

  test("LAYOUT-TITLE-02d: a pane that is no chat lists the panes open beside it", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-02" });
    await resetPaneStore(request, []);
    await seedProjectPane(request, project);
    await seedProjectInnerPanes(request, project, [{ id: "browser:window-title", type: "browser", title: "Listino", titleSource: "user", url: `${E2E_BASE}/favicon.ico` }], [inside.short]);
    await page.goto("/?windowChrome=mac");
    await expect(titleTab(page)).toHaveCount(1, { timeout: 20_000 });
    await page.getByRole("tree").getByText("Listino", { exact: true }).click();
    await expect(titleTab(page)).toContainText("Listino", { timeout: 10_000 });
    // As wide as what it says, the address too (BROWSER-TAB-ADDRESS-01).
    await expect(titleTab(page).getByTestId("pane-tab-address")).toHaveText(`${E2E_BASE}/favicon.ico`);
    await page.getByTestId("title-trail").getByTestId("breadcrumb-door").click();
    await choice(page, NAMES.short).click();
    await expect(titleLabel(page)).toHaveText(NAMES.short);
  });
});
