/**
 * A CELL OF A PROJECT, EXPANDED: ONE BAR, WHOLE (LAYOUT-52).
 *
 * The bar of the expanded view is the one a cell alone has: the project and the pane on the title row, the project's
 * commands, no second bar, no frame. Every piece of it is asked of the page: inside the window, nothing over it, clear
 * of the Mac's lights. With `SHOT_DIR` set the page is photographed before and after.
 *
 * @covers LAYOUT-52, CHROME-UNDER-02, CHAT-MYPROMPTS-01, LAYOUT-TITLE-01, PRAIL-01
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { canonicalTmpDir, initGitRepo, removeTmpDir } from "./helpers/file-project";
import { seedPrompts } from "./helpers/long-chat";
import { ownShare } from "./helpers/on-top";
import { openSplitProject, type SplitScene } from "./helpers/split-project";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.describe.configure({ timeout: 90_000 });

const ROOT = canonicalTmpDir("e2e-expanded-bar");
const PROJECT = join(ROOT, "sito-negozio");
const FILE = join(PROJECT, "prezzi.ts");
const FILE_TAB = "file:7f3c1f8e-1111-4222-8333-444455556666";
const CHAT = "Rifinire la pagina dei prezzi";
let chat = "";
let other = "";

test.beforeAll(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(FILE, Array.from({ length: 200 }, (_, i) => `export const prezzo${i} = ${i};`).join("\n"));
  const talk = async (name: string) => {
    const { id } = await createTopic(request, name, { projectPath: PROJECT });
    await seedPrompts(request, `topic:${id.slice(0, 8)}`, id, 6);
    return id;
  };
  chat = await talk(CHAT);
  other = await talk("Foto del catalogo");
});
test.afterAll(async ({ request }) => {
  for (const id of [chat, other]) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(ROOT);
});

const scene = (over: Partial<SplitScene>): SplitScene => ({
  project: PROJECT, chats: [chat, other], others: [{ id: FILE_TAB, type: "file", title: "prezzi.ts", filePath: FILE, preview: false }],
  // The chat to expand is in the LAST cell: the project's commands are in the first.
  cells: [[`chat:${other}`, FILE_TAB], [`chat:${chat}`]], tabs: "side", column: true, width: 1440, mac: true, ...over,
});

/** What is wrong with the bars on screen, piece by piece, and where they and the content are. */
const barsOf = (page: Page) => page.evaluate(() => {
  const seen = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(el).visibility !== "hidden"; };
  const bars = Array.from(document.querySelectorAll("#main-content .pane-chrome-bar")).filter(seen);
  const name = (el: Element) => el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? el.tagName;
  const lights = new URLSearchParams(location.search).get("windowChrome") === "mac" && document.getElementById("main-content")!.dataset.columnToggle === "content";
  const wrong: string[] = [];
  const pieces = bars.flatMap((bar) => Array.from(bar.querySelectorAll("button, [role=tab]"))).filter((el) => seen(el) && getComputedStyle(el).opacity !== "0" && getComputedStyle(el).pointerEvents !== "none");
  // A full strip scrolls and ends before the «+» (LAYOUT-TABS-02): of a tab past its end, what is on screen is what the strip shows.
  const shown = (el: Element): DOMRect => {
    const r = el.getBoundingClientRect();
    const strip = el.closest("[data-tab-list]")?.getBoundingClientRect();
    if (!strip) return r;
    const left = Math.max(r.left, strip.left);
    return new DOMRect(left, r.top, Math.max(0, Math.min(r.right, strip.right) - left), r.height);
  };
  const boxes = pieces.map((el) => ({ el, r: shown(el) })).filter(({ r }) => r.width > 1);
  // And each tab the strip cuts is whole once scrolled to, with the click its own.
  for (const list of bars.flatMap((bar) => Array.from(bar.querySelectorAll<HTMLElement>("[data-tab-list]")))) {
    const rest = list.scrollLeft;
    for (const tab of Array.from(list.querySelectorAll('[role="tab"]'))) {
      if (shown(tab).width >= tab.getBoundingClientRect().width - 1) continue;
      tab.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "instant" });
      const r = shown(tab);
      if (r.width < tab.getBoundingClientRect().width - 1) wrong.push(`${name(tab)} is cut wherever the strip is scrolled`);
      if (!tab.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))) wrong.push(`${name(tab)} is covered once scrolled to`);
      list.scrollTo({ left: rest, behavior: "instant" });
    }
  }
  for (const { el, r } of boxes) {
    if (r.left < -0.5 || r.right > innerWidth + 0.5 || r.top < -0.5) wrong.push(`${name(el)} is out of the window`);
    if (lights && r.left < 70 && r.top < 40) wrong.push(`${name(el)} is under the lights`);
    // A tab carries its own buttons: hitting one of them is hitting the tab.
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !(el.contains(hit) || hit.contains(el))) wrong.push(`${name(el)} is under ${hit ? name(hit) : "nothing"}`);
    for (const b of boxes) {
      if (b.el === el || b.el.contains(el) || el.contains(b.el)) continue;
      if (Math.min(r.right, b.r.right) - Math.max(r.left, b.r.left) > 1 && Math.min(r.bottom, b.r.bottom) - Math.max(r.top, b.r.top) > 1) wrong.push(`${name(el)} overlaps ${name(b.el)}`);
    }
  }
  const leaf = Array.from(document.querySelectorAll('[data-testid="project-window"] [data-split-leaf]')).filter(seen).map((el) => el.getBoundingClientRect());
  return {
    wrong, bars: bars.map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.bottom)]; }),
    said: bars.map((b) => (b as HTMLElement).innerText.replace(/\s+/g, " ")).join(" "),
    cell: { left: Math.round(leaf[0]!.left), top: Math.round(leaf[0]!.top), right: Math.round(leaf.at(-1)!.right), bottom: Math.round(leaf[0]!.bottom) },
    window: { left: Math.round(document.querySelector('[data-testid="project-window"]')!.getBoundingClientRect().left), width: innerWidth, height: innerHeight },
  };
});
/** The project's commands: the column's toggle first, by the name it says. */
const tools = (page: Page) => page.locator("#main-content .pane-chrome-bar button").filter({ visible: true, has: page.locator("svg.lucide-circle-play") });

const shoot = async (page: Page, name: string) => {
  if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `${name}-${test.info().project.name}.png`) });
};

for (const tabs of ["side", "top"] as const) for (const column of [true, false]) for (const width of [1440, 1024]) {
  test(`expanded at ${width}, tabs ${tabs}, column ${column ? "open" : "away"}: the bar a cell alone has`, async ({ browser }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-52" });
    const tag = `bar-${width}-${tabs}-${column ? "open" : "away"}`;
    const page = await openSplitProject(browser, scene({ tabs, column, width }));
    try {
      const field = page.locator(`[data-chat-topic-id="${chat}"]`).getByTestId("chat-message-input").filter({ visible: true }).first();
      await field.click();
      const rest = await barsOf(page);
      expect(rest.wrong, "divided, the bar is whole").toEqual([]);
      await shoot(page, `${tag}-0`);
      for (const chord of ["Meta+e", "Meta+Alt+e"]) {
        await page.keyboard.press(chord);
        await expect(page.locator("[data-pane-zoom]")).toHaveCount(1);
        await expect(page.getByTestId("cell-header-zoom").filter({ visible: true })).toHaveCount(1);
        const now = await barsOf(page);
        await shoot(page, `${tag}-1`);
        expect(now.wrong, "every piece is in the window, on top and clear of the others").toEqual([]);
        expect(now.said, "where one is: the project, then the pane").toMatch(new RegExp(`sito-negozio.*${CHAT}`));
        // One title row with the tabs at the side; with the tabs on top the app's strip and the cell's own.
        expect(now.bars.length).toBe(tabs === "side" ? 1 : 2);
        expect(now.bars[0], "the row stays where it was").toEqual(rest.bars[0]);
        if (tabs === "top") expect(now.bars[1]).toEqual(rest.bars[1]);
        // No frame, no empty band: it reaches the edges, and begins where the rows above it end, or behind them.
        expect(now.cell).toMatchObject({ left: now.window.left, right: now.window.width, bottom: now.window.height });
        expect(now.cell.top).toBeLessThanOrEqual(now.bars[0]![1]!);
        await expect(tools(page), "the project's commands came along").toHaveCount(1);
        // Out through the bar, with a real click.
        await page.getByTestId("cell-header-zoom").filter({ visible: true }).click();
        await expect(page.locator("[data-pane-zoom]")).toHaveCount(0);
        expect((await barsOf(page)).bars).toEqual(rest.bars);
        await expect(tools(page)).toHaveCount(1);
        await field.click();
      }
    } finally { await page.context().close(); }
  });
}

// `frost`: the Mac app, whose window lets the desktop through. There the page ends at the bar instead of a ground.
for (const [dark, frost] of [[true, false], [false, false], [true, true]] as const) test(`the strip of tabs has its ground, ${dark ? "dark" : "light"}${frost ? " on the Mac app" : ""}: nothing is read past the last tab`, async ({ browser }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-02" });
  const page = await openSplitProject(browser, scene({ tabs: "top", mac: false, dark }));
  try {
    if (frost) await page.evaluate(() => document.documentElement.classList.add("native-frost"));
    const list = page.locator(`[data-chat-topic-id="${chat}"]`).getByTestId("chat-message-list").filter({ visible: true }).first();
    const bar = page.locator('[data-testid="project-window"] .pane-chrome-bar').last();
    const box = (await bar.boundingBox())!;
    const last = (await bar.locator('[role="tab"]').last().boundingBox())!;
    const clip = { x: last.x + last.width + 12, y: box.y + 2, width: 160, height: box.height - 4 };
    /** How far apart the lightest and the darkest pixel are, of 255: words are far, a ground is flat. */
    const spread = async () => page.evaluate(async (png) => {
      const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const ctx = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height }).getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, img.width, img.height);
      let [low, high] = [255, 0];
      for (let i = 0; i < data.length; i += 4) { low = Math.min(low, data[i]!); high = Math.max(high, data[i]!); }
      return high - low;
    }, (await page.screenshot({ clip, animations: "disabled" })).toString("base64"));
    await list.hover();
    let most = 0;
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, i ? -23 : -600);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      most = Math.max(most, await spread());
    }
    await shoot(page, `strip-${frost ? "frost" : dark ? "dark" : "light"}`);
    expect(most, "levels, of 255").toBeLessThanOrEqual(12);
  } finally { await page.context().close(); }
});

for (const tabs of ["side", "top"] as const) for (const column of [true, false]) {
  test(`the line of the message being answered, tabs ${tabs}, column ${column ? "open" : "away"}: never missing, on top, and it takes a click`, async ({ browser }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-MYPROMPTS-01" });
    const page = await openSplitProject(browser, scene({ tabs, column }));
    try {
      const pane = page.locator(`[data-find-pane][data-chat-topic-id="${chat}"]`).filter({ visible: true });
      await pane.getByTestId("chat-message-input").click();
      await page.keyboard.press("Meta+e");
      await expect(page.locator("[data-pane-zoom]")).toHaveCount(1);
      const scroller = pane.getByTestId("chat-message-list");
      await expect(pane.locator('[data-role="user"]').last()).toBeVisible();
      const foot = Math.max(...(await barsOf(page)).bars.map((b) => b[1]!));
      /**
       * Scrolled there and at rest: whether the line shows, and whether a message of the person is still to be read under
       * the bar. At rest is ten frames with the same answer: the list measures the rows it has just drawn.
       */
      const at = (top: number) => scroller.evaluate((el, [y, foot]) => {
        el.scrollTop = y!;
        const read = () => {
          // Of this chat: the one in the cell put away keeps a line of its own.
          const line = el.closest("[data-find-pane]")!.querySelector('[data-testid="my-prompt-line"]');
          const rows = Array.from(el.querySelectorAll('[data-role="user"]'), (m) => m.closest("[data-index]")!.getBoundingClientRect());
          return { line: !!line, message: rows.some((r) => r.bottom > foot! && r.top < foot! + 40), top: el.scrollTop };
        };
        return new Promise<ReturnType<typeof read>>((done) => {
          let was = read();
          let still = 0;
          const frame = () => {
            const now = read();
            still = JSON.stringify(now) === JSON.stringify(was) ? still + 1 : 0;
            was = now;
            if (still >= 10) done(now); else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        });
      }, [top, foot]);
      const end = await scroller.evaluate((el) => el.scrollTop);
      const missing: number[] = [];
      const seen = { line: 0, message: 0 };
      let shown = -1;
      // Eight points at a time, over most of a screen: a message passes behind the bar more than once.
      for (let up = 0; up < 720; up += 8) {
        const { line, message } = await at(end - up);
        if (!line && !message) missing.push(up);
        if (line && shown < 0) shown = up;
        seen.line += Number(line);
        seen.message += Number(message);
      }
      expect(Math.min(seen.line, seen.message), "both were met on the way").toBeGreaterThan(5);
      expect(missing, "points of the scroll with neither the message nor its line").toEqual([]);

      for (let up = shown; up < 720 && !(await at(end - up)).line; up += 8);
      const line = pane.getByTestId("my-prompt-line");
      await expect(line).toHaveCount(1);
      expect((await line.boundingBox())!.y, "it begins at the foot of the bar").toBeGreaterThanOrEqual(foot - 1);
      expect((await ownShare(page, `[data-find-pane][data-chat-topic-id="${chat}"] [data-testid="my-prompt-line"]`))[0]).toBeGreaterThanOrEqual(0.97);
      await shoot(page, `line-${tabs}-${column ? "open" : "away"}`);
      const n = Number(await line.getAttribute("data-prompt-number"));
      await pane.getByTestId("my-prompt-prev").click();
      await expect(line).toHaveAttribute("data-prompt-number", String(n - 1));
      await pane.getByTestId("my-prompt-next").click();
      await expect(line).toHaveAttribute("data-prompt-number", String(n));
    } finally { await page.context().close(); }
  });
}

test.describe("a project with a logo, changes, a process that runs and a chat with a long name", () => {
  const SHOP = join(ROOT, "negozio-di-bari");
  const LONG = "Confronto fra i preventivi dei tre fornitori per il nuovo magazzino di Bari, con tempi di consegna, garanzie e penali";
  let long = "";
  let side = "";
  let running = "";

  test.beforeAll(async ({ request }) => {
    mkdirSync(SHOP, { recursive: true });
    writeFileSync(join(SHOP, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#e5484d"/><circle cx="16" cy="16" r="8" fill="#fff"/></svg>');
    writeFileSync(join(SHOP, "package.json"), JSON.stringify({ name: "negozio-di-bari", scripts: { dev: "sleep 600" } }));
    initGitRepo(SHOP);
    for (let i = 0; i < 12; i++) writeFileSync(join(SHOP, `scheda-${i}.md`), "Da rivedere\n");
    long = (await createTopic(request, LONG, { projectPath: SHOP })).id;
    side = (await createTopic(request, "Foto", { projectPath: SHOP })).id;
    await seedPrompts(request, `topic:${long.slice(0, 8)}`, long, 4);
    const started = await request.post(`${E2E_BASE}/api/scripts/run`, { data: { projectPath: SHOP, scriptName: "dev" } });
    expect(started.ok(), await started.text()).toBe(true);
    running = ((await started.json()) as { processId: string }).processId;
  });
  test.afterAll(async ({ request }) => {
    await request.post(`${E2E_BASE}/api/scripts/${running}/stop`).catch(() => {});
    for (const id of [long, side]) await deleteTopic(request, id).catch(() => {});
  });

  const shop = (over: Partial<SplitScene>) => scene({ project: SHOP, chats: [long, side], others: [], cells: [[`chat:${side}`], [`chat:${long}`]], ...over });
  const expand = async (page: Page) => {
    await page.locator(`[data-find-pane][data-chat-topic-id="${long}"]`).filter({ visible: true }).getByTestId("chat-message-input").click();
    await page.keyboard.press("Meta+e");
    await expect(page.locator("[data-pane-zoom]")).toHaveCount(1);
  };
  const badges = (page: Page) => page.locator('#main-content [data-testid="project-rail-button"] > span').filter({ visible: true });

  for (const tabs of ["side", "top"] as const) for (const dark of [true, false]) test(`one icon, and the counts inside the bar, tabs ${tabs}, ${dark ? "dark" : "light"}`, async ({ browser }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-52" });
    const page = await openSplitProject(browser, shop({
      tabs, dark, width: 1600,
      // The window of the chat's pages, expanded: its bar is right under the title row.
      before: async (request) => {
        const saved = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${long}`, { data: { mode: "exp", minPos: null, expandedWidth: 480, tabs: [{ contextId: `${long}-p`, url: "about:blank", title: "Listino", openedBy: "user" }], activeContextId: `${long}-p`, promoted: [] } });
        expect(saved.ok()).toBe(true);
      },
    }));
    try {
      await expand(page);
      await expect(badges(page)).toHaveText(["12", "1"], { timeout: 30_000 });
      await expect(page.getByTestId("topic-browser-window")).toHaveAttribute("data-mode", "exp", { timeout: 20_000 });
      await page.mouse.move(700, 600);
      await shoot(page, `logo-${tabs}-${dark ? "dark" : "light"}`);
      const seen = await page.evaluate(() => {
        const pages = document.querySelector('[data-testid="topic-browser-window"]')!;
        return {
          under: pages.getBoundingClientRect().top, edge: getComputedStyle(pages).borderTopWidth,
          counts: Array.from(document.querySelectorAll('#main-content [data-testid="project-rail-button"] > span')).filter((e) => e.getBoundingClientRect().width > 0).map((e) => {
            const r = e.getBoundingClientRect();
            const bar = e.closest(".pane-chrome-bar")!.getBoundingClientRect();
            const points = [[r.left + 3, r.top + r.height / 2], [r.right - 3, r.top + r.height / 2], [r.left + r.width / 2, r.top + 1.5], [r.left + r.width / 2, r.bottom - 1.5]];
            const icon = e.parentElement!.querySelector("svg")!.getBoundingClientRect();
            return { beside: r.left - icon.right, foot: bar.bottom - r.bottom, right: innerWidth - r.right, bottom: r.bottom, whole: points.every(([x, y]) => { const hit = document.elementFromPoint(x!, y!); return !!hit && (e.contains(hit) || hit.contains(e)) && !!hit.closest('[data-testid="project-rail-button"]'); }) };
          }),
        };
      });
      expect(seen.edge, "no second line under the bar").toBe("0px");
      for (const c of seen.counts) {
        expect(c.whole, "the count is not cut").toBe(true);
        // In the strip the icon is small: its count is beside it, not over it (PRAIL-01).
        if (tabs === "top") expect(c.beside, "the icon is seen whole").toBeGreaterThanOrEqual(1);
        // On the title row the last one is at the window's corner: clear of both edges.
        expect(c.foot, "nor on the foot of its bar").toBeGreaterThanOrEqual(tabs === "side" ? 3 : 1);
        expect(c.right, "nor on the edge of the window").toBeGreaterThanOrEqual(3);
        expect(c.bottom).toBeLessThanOrEqual(seen.under);
      }
      if (tabs === "side") {
        const crumb = page.locator(`#main-content .pane-chrome-bar [role="tab"][data-pane-id^="project:"]`).filter({ visible: true });
        await expect(crumb).toHaveCount(1);
        await expect(crumb.locator("img")).toHaveCount(1);
        await expect(crumb.getByTestId("tab-project-marker")).toHaveCount(0);
        const icon = await crumb.locator("img").evaluate((el) => {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.right - 2, r.bottom - 2);
          return { width: r.width, height: r.height, loaded: (el as HTMLImageElement).naturalWidth > 0, mark: !!el.parentElement!.querySelector(".tab-corner-mark"), own: !!hit && (hit === el || hit.contains(el)) };
        });
        expect(icon).toMatchObject({ width: 14, height: 14, loaded: true, mark: false, own: true });
      }
    } finally { await page.context().close(); }
  });

  for (const [width, column] of [[3440, true], [1440, true], [1440, false], [1024, false], [1024, true]] as const) test(`a long name at ${width}, column ${column ? "open" : "away"}: whole while there is room`, async ({ browser }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-01" });
    const page = await openSplitProject(browser, shop({ width, column }));
    try {
      await expand(page);
      await page.mouse.move(700, 600);
      await shoot(page, `name-${width}-${column ? "open" : "away"}`);
      const said = await page.evaluate((id) => {
        const tab = Array.from(document.querySelectorAll(`#main-content .pane-chrome-bar [role="tab"][data-pane-id="chat:${id}"]`)).find((e) => e.getBoundingClientRect().width > 0)!;
        const label = tab.querySelector<HTMLElement>('[data-testid="pane-tab-label"]')!;
        const commands = Array.from(tab.closest(".pane-chrome-bar")!.querySelectorAll('[data-testid="title-page-commands"], [data-testid="title-project-tools"]')).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
        const project = tab.closest(".pane-chrome-bar")!.querySelector<HTMLElement>('[role="tab"][data-pane-id^="project:"] [data-testid="pane-tab-label"]');
        return { text: label.textContent, needs: label.scrollWidth, has: label.clientWidth, free: Math.min(...commands.map((r) => r.left)) - tab.getBoundingClientRect().right, project: project?.clientWidth ?? 0 };
      }, long);
      expect(said.text).toContain(LONG);
      test.info().annotations.push({ type: "measure", description: JSON.stringify(said) });
      console.log(`NAME ${test.info().project.name} ${width} ${column ? "open" : "away"} ${JSON.stringify({ ...said, text: undefined })}`);
      if (width >= 1440) expect(said.needs, "it is read whole").toBeLessThanOrEqual(said.has + 1);
      // Cut, there is no room left beside it, and the project gave way first.
      if (said.needs > said.has + 1) {
        expect(said.free, "no room is left unused").toBeLessThanOrEqual(24);
        expect(said.project, "the project is down to its icon").toBeLessThanOrEqual(24);
      }
    } finally { await page.context().close(); }
  });
});
