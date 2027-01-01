/**
 * CLOSED IS CLOSED. A folder, a project or a chat the person shut leaves nothing under it: not the chat in front, not who
 * works, not who asks. The shut row says it all, and nothing opens it again but the person.
 *
 * The rows inside are alive while it is shut: one asks, two work, one failed, and the computer keeps talking.
 *
 * @covers LAYOUT-50
 */
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { attentionUpdated } from "./helpers/attention";
import { dropRowScene, KIDS, openRowScene, PHOTOS, RECIPES, ROWS, seedRowScene, SHOP, type RowScene } from "./helpers/row-scene";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const OUTER = "Clienti", INNER = "Archivio", OTHER = "Personale", LOOSE = "Lista della spesa";
let scene: RowScene;
let loose = "";
const folders: Record<string, string> = {};
test.beforeAll(async ({ request }) => {
  scene = await seedRowScene(request);
  loose = (await createTopic(request, LOOSE)).id;
  const make = async (name: string, project: string, parentId: string | null) => {
    const res = await request.post(`${E2E_BASE}/api/sidebar-folders`, { data: { name, parentId, items: [`project:${scene.path(project)}`] } });
    expect(res.status(), await res.text()).toBe(201);
    folders[name] = ((await res.json()) as { folderId: string }).folderId;
  };
  await make(OUTER, SHOP, null);
  await make(INNER, RECIPES, folders[OUTER]!);
  await make(OTHER, PHOTOS, null);
});
test.afterAll(async ({ request }) => {
  for (const id of Object.values(folders).reverse()) await request.delete(`${E2E_BASE}/api/sidebar-folders/${id}`).catch(() => {});
  if (loose) await deleteTopic(request, loose).catch(() => {});
  if (scene) await dropRowScene(request, scene);
});

const COLUMN = '[aria-label="Topics sidebar"]';
const FOLDERS_API = /\/api\/sidebar-folders/;
const project = (name: string) => `[data-project-folder]:has([data-testid="project-toggle-${name}"])`;
const folder = (name: string) => `[data-sidebar-folder="${folders[name]}"]`;
const headOf = (box: string) => `${box} .row-card`;
const press = (page: Page, kind: "folder" | "project", name: string) => page.getByTestId(`${kind}-chevron-${name}`).click();

async function openScene(browser: Browser, request: APIRequestContext, width: number, motion = true) {
  for (const id of Object.values(folders)) await request.patch(`${E2E_BASE}/api/sidebar-folders/${id}`, { data: { open: true } });
  const phone = width === 390;
  const context = await browser.newContext({
    viewport: phone ? { width, height: 844 } : { width: 1440, height: 1100 },
    ...(phone ? { hasTouch: true, isMobile: true } : {}), reducedMotion: motion ? "no-preference" : "reduce",
  });
  const page = await context.newPage();
  if (phone) await page.addInitScript(() => { localStorage.setItem("topics-mobile-drawer-collapsed", "0"); });
  const live = await openRowScene(page, request, scene, { width: phone ? 256 : width });
  return { page, live, close: () => context.close() };
}

/** Shut, a row is alone: then, at every frame, the most that comes back under it. */
async function watch(page: Page, box: string, ms: number): Promise<string[]> {
  await expect(page.locator(headOf(box)), "still drawn under what was shut").toHaveCount(1, { timeout: 8_000 });
  return backUnder(page, box, ms);
}
const backUnder = (page: Page, box: string, ms: number) => page.evaluate(async ({ box, ms }) => {
  const under = () => [...document.querySelectorAll<HTMLElement>(`${box} .row-card`)].slice(1).filter((r) => r.getBoundingClientRect().height > 0).map((r) => r.querySelector("[data-row-name]")?.textContent ?? "?");
  if (!document.querySelector(`${box} .row-card`)) throw new Error(`no row for ${box}`);
  const from = performance.now();
  let most: string[] = [];
  while (performance.now() - from < ms) {
    await new Promise((r) => requestAnimationFrame(r));
    const now = under();
    if (now.length > most.length) most = now;
  }
  return most;
}, { box, ms });

/** Who works says so again and again, and the chats are written: what an agent at work sends. */
function keepTalking(live: Awaited<ReturnType<typeof openRowScene>>): () => void {
  let n = 0;
  const timer = setInterval(() => {
    n++;
    live.send(attentionUpdated(`topic:${scene.ids[ROWS.family]}`, { state: "working", since: new Date(Date.now() - n * 100).toISOString() }));
    live.send(attentionUpdated(`topic:${scene.ids[ROWS.still]}`, n % 2 ? { state: "working" } : { state: "finished", unread: 1 }));
    live.send({ type: "sidebar-folders:updated" });
  }, 120);
  return () => clearInterval(timer);
}

for (const width of [256, 288, 390]) {
  test(`shut one inside the other, with agents at work, nothing is left under them (${width})`, async ({ browser, request }) => {
    const { page, live, close } = await openScene(browser, request, width);
    let quiet = () => {};
    try {
      // A chat of the project in front: the one a shut project used to keep.
      if (width !== 390) await page.locator(COLUMN).getByRole("treeitem", { name: ROWS.still, exact: true }).click();
      quiet = keepTalking(live);
      await press(page, "project", SHOP);
      expect.soft(await watch(page, project(SHOP), 2_000), "the project").toEqual([]);
      await press(page, "folder", INNER);
      expect.soft(await watch(page, folder(INNER), 2_000), "the folder in the folder").toEqual([]);
      await press(page, "project", SHOP);
      await press(page, "folder", OUTER);
      expect.soft(await watch(page, folder(OUTER), 2_000), "the folder, its project open").toEqual([]);
      await expect(page.locator(headOf(folder(OUTER)))).toHaveCount(1);
    } finally { quiet(); await close(); }
  });

  test(`a slow server never opens again what was shut (${width})`, async ({ browser, request }) => {
    const { page, close } = await openScene(browser, request, width);
    try {
      await page.route(FOLDERS_API, async (route) => {
        // Answered one after the other, each with the tree as it was when it was written.
        if (route.request().method() !== "PATCH") return route.fallback();
        const answer = await route.fetch();
        await new Promise((r) => setTimeout(r, 3_000));
        await route.fulfill({ response: answer });
      });
      await press(page, "folder", OUTER);
      await expect(page.locator(folder(OUTER)).locator(".row-card")).toHaveCount(1);
      await press(page, "folder", OTHER);
      const [outer, other] = await Promise.all([watch(page, folder(OUTER), 5_000), watch(page, folder(OTHER), 5_000)]);
      expect.soft(outer, "the first one shut").toEqual([]);
      expect.soft(other, "the second one shut").toEqual([]);
    } finally { await close(); }
  });

  test(`a server that fails does not open again what was shut (${width})`, async ({ browser, request }) => {
    const { page, close } = await openScene(browser, request, width);
    try {
      let down = true;
      await page.route(FOLDERS_API, (route) => (down && route.request().method() === "PATCH" ? route.fulfill({ status: 503, json: { error: "restarting" } }) : route.fallback()));
      await press(page, "folder", OUTER);
      expect.soft(await watch(page, folder(OUTER), 2_500)).toEqual([]);
      // Back up, it learns it: the folder is shut there too.
      down = false;
      await expect.poll(async () => ((await (await request.get(`${E2E_BASE}/api/sidebar-folders`)).json()) as { folders: { id: string; open: boolean }[] }).folders.find((f) => f.id === folders[OUTER])?.open, { timeout: 20_000 }).toBe(false);
    } finally { await close(); }
  });

  test(`a list read before the press does not open again what was shut (${width})`, async ({ browser, request }) => {
    const { page, live, close } = await openScene(browser, request, width);
    try {
      let held = false, read = false;
      await page.route(FOLDERS_API, async (route) => {
        if (route.request().method() !== "GET" || held) return route.fallback();
        held = true;
        const answer = await route.fetch();
        read = true;
        await new Promise((r) => setTimeout(r, 1_500));
        await route.fulfill({ response: answer });
      });
      live.send({ type: "sidebar-folders:updated" });
      await expect.poll(() => read).toBe(true);
      await press(page, "folder", OUTER);
      expect(await watch(page, folder(OUTER), 3_000)).toEqual([]);
    } finally { await close(); }
  });

  test(`a fold whose motion never ends leaves nothing drawn (${width})`, async ({ browser, request }) => {
    const { page, close } = await openScene(browser, request, width);
    try {
      // The motion is taken away as it starts: a page put aside, a second move of the same rows.
      await page.evaluate(() => {
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (...args) {
          const motion = animate.apply(this, args);
          if ((this as HTMLElement).dataset?.disclosure !== undefined) setTimeout(() => motion.cancel(), 40);
          return motion;
        };
      });
      await press(page, "folder", OUTER);
      expect(await watch(page, folder(OUTER), 2_000)).toEqual([]);
    } finally { await close(); }
  });
}

test("a project shut by hand stays shut: another tab, a turn that ends, a reload", async ({ browser, request }) => {
  const { page, live, close } = await openScene(browser, request, 288);
  try {
    await page.locator(COLUMN).getByRole("treeitem", { name: ROWS.still, exact: true }).click();
    await press(page, "project", SHOP);
    const arrow = page.getByTestId(`project-chevron-${SHOP}`);
    await expect(arrow).toHaveAttribute("aria-expanded", "false");
    await page.locator(COLUMN).getByRole("treeitem", { name: LOOSE, exact: true }).click();
    live.send(attentionUpdated(`topic:${scene.ids[ROWS.still]}`, { state: "needs-you", reason: "question", detail: "Quale?" }));
    live.send(attentionUpdated(`topic:${scene.ids[ROWS.family]}`, { state: "finished", unread: 1 }));
    expect.soft(await watch(page, project(SHOP), 2_500), "another tab opened").toEqual([]);
    await expect.soft(arrow).toHaveAttribute("aria-expanded", "false");
    await page.reload();
    await expect(arrow).toBeVisible({ timeout: 20_000 });
    expect.soft(await watch(page, project(SHOP), 2_500), "after a reload").toEqual([]);
  } finally { await close(); }
});

test("going to a chat on purpose opens what was shut around it", async ({ browser, request }) => {
  const { page, close } = await openScene(browser, request, 288);
  try {
    await press(page, "project", SHOP);
    await press(page, "folder", OUTER);
    await expect(page.locator(folder(OUTER)).locator(".row-card")).toHaveCount(1);
    // What the bell, a question and a link send.
    await page.evaluate((topicId) => { window.dispatchEvent(new CustomEvent("topics:open-topic", { detail: { topicId, mode: "permanent", reveal: true } })); }, scene.ids[ROWS.still]);
    await expect(page.locator(COLUMN).getByRole("treeitem", { name: ROWS.still, exact: true })).toHaveAttribute("aria-selected", "true");
  } finally { await close(); }
});

test("a chat shut over the one in front leaves nothing under it, and says where one is", async ({ browser, request }) => {
  const { page, close } = await openScene(browser, request, 288);
  try {
    const mother = page.locator(COLUMN).getByRole("treeitem", { name: ROWS.family, exact: true });
    const arrow = mother.getByTestId("subagents-accordion");
    if ((await arrow.getAttribute("aria-expanded")) !== "true") await arrow.click();
    await page.locator(COLUMN).getByRole("treeitem", { name: KIDS[0], exact: true }).click();
    await expect(page.locator(COLUMN).getByRole("treeitem", { name: KIDS[0], exact: true })).toHaveAttribute("aria-selected", "true");
    await arrow.click();
    await expect(page.locator(COLUMN).getByRole("treeitem", { name: KIDS[0], exact: true })).toHaveCount(0);
    await expect(mother).toHaveAttribute("data-front", "true");
    // Folded up to the folder, the one shut on top says it.
    await press(page, "project", SHOP);
    await expect(page.locator(headOf(project(SHOP))).first()).toHaveAttribute("data-front", "true");
    await press(page, "folder", OUTER);
    await expect(page.locator(headOf(folder(OUTER))).first()).toHaveAttribute("data-front", "true");
  } finally { await close(); }
});
