/**
 * THE COLOUR OF AN OPEN FOLDER STAYS UNDER ITS ROWS: in a folder whose colour is
 * kin to amber or red, a row that asks and one in error stand off the ground nearly
 * as much as on the grey of a folder with no colour, and every word is read.
 *
 * @covers TOPIC-FOLDER-03
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { cardAtWork, dropRowScene, openRowScene, ROWS, seedRowScene, SHOP, STUDIO, type RowScene } from "./helpers/row-scene";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 180_000 });

const AMBER = "#f59e0b", RED = "#ef4444", PINK = "#ec4899";
const COLORS = ["#6366f1", "#0ea5e9", "#10b981", AMBER, RED, PINK, "#8b5cf6", "#64748b"];
const OUTER = "e2e-tint-out", INNER = "e2e-tint-in";
const api = `${E2E_BASE}/api/sidebar-folders`;

let scene: RowScene;
let made: string[] = [];
test.beforeAll(async ({ request }) => {
  scene = await seedRowScene(request);
  // One card at work beside the one in review: the pill of the project has both its inks to read.
  const { board, id } = await cardAtWork(request, scene, "Prove del pagamento");
  scene.cards.push([board, id]);
});
test.afterEach(async ({ request }) => {
  for (const id of made.reverse()) await request.delete(`${api}/${id}`).catch(() => {});
  made = [];
});
test.afterAll(async ({ request }) => { if (scene) await dropRowScene(request, scene); });

async function folder(request: APIRequestContext, name: string, project: string, parentId?: string): Promise<string> {
  const res = await request.post(api, { data: { name, items: [`project:${scene.path(project)}`], ...(parentId ? { parentId } : {}) } });
  expect(res.status(), await res.text()).toBe(201);
  const { folderId } = (await res.json()) as { folderId: string };
  made.push(folderId);
  return folderId;
}

async function paint(page: Page, request: APIRequestContext, folders: Record<string, [id: string, color: string | null]>): Promise<void> {
  for (const [name, [id, color]] of Object.entries(folders)) {
    const res = await request.patch(`${api}/${id}`, { data: { color } });
    expect(res.ok(), await res.text()).toBe(true);
    await expect.poll(() => page.locator(`[data-testid="sidebar-folder-${name}"] [data-sidebar-folder-head]`).first()
      .evaluate((el) => (el.parentElement as HTMLElement).style.getPropertyValue("--island-tint")), { message: `${name} in ${color}` }).toBe(color ?? "");
  }
}

/** How far the asking and the failed row stand off their ground (OKLab, ×100), and the hardest word to read in the folder. */
const look = (page: Page) => page.evaluate(([root, asks, failed]) => {
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
  const fill = (c: string) => { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); };
  const px = () => [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  const lum = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  const lab = ([r, g, b]: number[]) => {
    const l = Math.cbrt(0.4122214708 * r! + 0.5363325363 * g! + 0.0514459929 * b!), m = Math.cbrt(0.2119034982 * r! + 0.6806995451 * g! + 0.1073969566 * b!), s = Math.cbrt(0.0883024619 * r! + 0.2817188376 * g! + 0.6299787005 * b!);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  };
  // Once per card: each probe added to the page restyles it, and one per word took WebKit past the time limit.
  const washed = new Map<Element, string[]>();
  const washes = (el: Element) => {
    const known = washed.get(el) ?? ["--chrome-solid", "--wash"].map((token) => {
      const probe = document.createElement("i");
      probe.style.backgroundColor = `var(${token})`;
      el.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    washed.set(el, known);
    return known;
  };
  /** Paints what stands behind the last of the chain, from the window in. */
  const behind = (chain: Element[]) => {
    fill(document.documentElement.classList.contains("dark") ? "#000" : "#fff");
    let opacity = 1;
    for (const el of chain) {
      const cs = getComputedStyle(el);
      opacity *= Number(cs.opacity);
      fill(cs.backgroundColor);
      if (el.matches("[data-project-shell], [data-nested-shell]")) {
        const ground = getComputedStyle(el, "::before");
        if (ground.backgroundImage === "none") fill(ground.backgroundColor);
        else for (const color of washes(el)) fill(color);
      }
    }
    return opacity;
  };
  const chainOf = (el: Element) => { const chain: Element[] = []; for (let e: Element | null = el; e; e = e.parentElement) chain.unshift(e); return chain; };
  const box = document.querySelector(`[data-testid="sidebar-folder-${root}"]`)!;
  const apart = (name: string) => {
    const row = [...box.querySelectorAll(".row-card")].find((r) => r.querySelector("[data-row-name]")?.textContent === name)!;
    const chain = chainOf(row);
    behind(chain.slice(0, -1));
    const ground = lab(px());
    behind(chain);
    return Math.hypot(...lab(px()).map((v, i) => v - ground[i]!)) * 100;
  };
  let read = 21, word = "";
  for (const el of box.querySelectorAll("*")) {
    const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent!.trim()).join("");
    const r = el.getBoundingClientRect();
    if (!text || !r.width || !r.height) continue;
    const opacity = behind(chainOf(el));
    const back = lum(px());
    ctx.globalAlpha = opacity;
    fill(getComputedStyle(el).color);
    ctx.globalAlpha = 1;
    const ink = lum(px());
    const ratio = (Math.max(back, ink) + 0.05) / (Math.min(back, ink) + 0.05);
    if (ratio < read) { read = ratio; word = text; }
  }
  return { asks: apart(asks), failed: apart(failed), read, word };
}, [OUTER, ROWS.asks, ROWS.failed] as const);

for (const theme of ["light", "dark"] as const) {
  test(`TOPIC-FOLDER-03q: what asks and what failed stand off a warm folder, and every word is read (${theme})`, async ({ browser, request }, info) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2, colorScheme: theme });
    const page = await context.newPage();
    const shot = async (name: string) => {
      const body = await page.locator('[aria-label="Topics sidebar"]').first().screenshot({ path: info.outputPath(`${name}-${theme}.png`) });
      await info.attach(`${name}-${theme}`, { body, contentType: "image/png" });
    };
    const seen: Record<string, Awaited<ReturnType<typeof look>>> = {};
    try {
      const outer = await folder(request, OUTER, SHOP);
      await openRowScene(page, request, scene);
      const row = (name: string) => page.getByRole("treeitem", { name, exact: true });
      await expect(row(ROWS.asks)).toBeVisible();
      await expect(row(ROWS.failed)).toBeVisible();
      await expect(page.getByTestId(`project-board-${SHOP}`).locator("[data-count]")).toHaveCount(2);
      await page.mouse.move(900, 700);
      for (const color of [null, ...COLORS]) {
        await paint(page, request, { [OUTER]: [outer, color] });
        seen[`one ${color}`] = await look(page);
        if (color === AMBER || color === RED) await shot(`one-${color === AMBER ? "amber" : "red"}`);
      }
      const inner = await folder(request, INNER, SHOP, outer);
      await expect(page.getByTestId(`sidebar-folder-${INNER}`).getByTestId(`project-toggle-${SHOP}`)).toBeVisible();
      for (const [out, into] of [[null, null], ...COLORS.map((c) => [c, c]), ...COLORS.map((c) => ["#10b981", c]), [AMBER, RED], [RED, AMBER]] as [string | null, string | null][]) {
        await paint(page, request, { [OUTER]: [outer, out], [INNER]: [inner, into] });
        seen[`two ${out} ${into}`] = await look(page);
        if (out === AMBER && into === RED) await shot("two-red-in-amber");
        if (out === RED && into === AMBER) await shot("two-amber-in-red");
      }
      await info.attach("measures", { body: JSON.stringify(seen, null, 1), contentType: "application/json" });
      console.log(theme, Object.entries(seen).map(([k, v]) => `${k}: ${v.asks.toFixed(1)}/${v.failed.toFixed(1)} ${v.read.toFixed(2)} «${v.word.slice(0, 18)}»`).join("\n"));
      for (const [name, v] of Object.entries(seen)) {
        const grey = seen[name.startsWith("one") ? "one null" : "two null null"]!;
        expect.soft(v.asks, `${name}: the amber row off its ground`).toBeGreaterThan(grey.asks * 0.75);
        expect.soft(v.failed, `${name}: the red row off its ground`).toBeGreaterThan(grey.failed * 0.75);
        expect.soft(v.read, `${name}: «${v.word}»`).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      await context.close();
    }
  });
}
