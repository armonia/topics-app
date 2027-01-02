/**
 * sidebar-project-folder.spec.ts: a project with merged folders of its own is a
 * folder in the sidebar. It lists its three projects (none with a chat), folds
 * with one click and remembers it, none of them sits on the first level, and a
 * project can be dragged out of it and back in.
 *
 * @covers TOPIC-FOLDER-01
 * @covers TOPIC-FOLDER-02
 * @covers TOPIC-FOLDER-03
 * @covers PROJECT-FILING-01
 */
import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { attentionUpdated } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { setPins } from "./helpers/pinned-calendar-tile";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE } from "./helpers/test-server";
import { videoAt } from "./video-evidence";

const test = base;
hermetic(test);
test.use({ video: videoAt("on", { width: 1360, height: 860 }), viewport: { width: 1360, height: 860 } });

const STAMP = Date.now();
const ROOT = `${canonicalTmpRoot()}/e2e-folder-${STAMP}`;
const FOLDER = "e2e-folder-box";
const KIDS = ["e2e-folder-alpha", "e2e-folder-beta", "e2e-folder-gamma"];
const rowIds: Record<string, string> = {};
// The folder reads as its directory like any first-level row; its projects' directories are not called like them.
const pathOf = (name: string) => `${ROOT}/${name === FOLDER ? name : `${name}-dir`}`;

const exactly = (name: string) => new RegExp(`^${name}$`);
const member = (page: Page, name: string) => page.locator(`[data-folder-member="${name}"]`);
/** Every sidebar row of this name, wherever it sits: a second one would be on the first level. */
const anyRow = (page: Page, name: string) => page.getByTestId(`project-toggle-${name}`);

async function openSidebar(page: Page) {
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await expect(projectRow(page, exactly(FOLDER))).toBeVisible({ timeout: 15_000 });
}

test.describe("Project folder in the sidebar", () => {
  test.beforeAll(async ({ request }) => {
    for (const name of [FOLDER, ...KIDS]) {
      const path = pathOf(name);
      mkdirSync(path, { recursive: true });
      writeFileSync(`${path}/README.md`, `# ${name}\n`);
      const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
      expect(res.status(), await res.text()).toBe(201);
      rowIds[name] = ((await res.json()) as { id: string }).id;
    }
    for (const name of KIDS) {
      const res = await request.patch(`${E2E_BASE}/api/projects/${rowIds[name]}`, { data: { parentId: rowIds[FOLDER], mergeMode: "accorpa" } });
      expect(res.ok(), await res.text()).toBe(true);
    }
  });

  test.afterAll(async ({ request }) => {
    for (const name of [...KIDS, FOLDER]) await request.delete(`${E2E_BASE}/api/projects/${rowIds[name]}`).catch(() => {});
    removeTmpDir(ROOT);
  });

  test("TOPIC-FOLDER-01: lists its projects, folds, and remembers it", async ({ page }, testInfo) => {
    await resetPaneStore(page.request, []);
    await page.goto("/");
    await openSidebar(page);
    const chevron = page.getByTestId(`project-chevron-${FOLDER}`);
    for (const name of KIDS) await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await chevron.click();
    for (const name of KIDS) {
      await expect(member(page, name).getByTestId(`project-toggle-${name}`)).toBeVisible();
      await expect(anyRow(page, name)).toHaveCount(1);
    }
    await page.screenshot({ path: testInfo.outputPath("folder-open.png") });
    await page.reload();
    await openSidebar(page);
    for (const name of KIDS) await expect(member(page, name)).toBeVisible();
    await chevron.click();
    for (const name of KIDS) await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("folder-closed.png") });
  });

  test("TOPIC-FOLDER-02: a project is dragged out of the folder and back in", async ({ page }) => {
    const [name] = KIDS;
    await resetPaneStore(page.request, []);
    await page.goto("/");
    await openSidebar(page);
    const chevron = page.getByTestId(`project-chevron-${FOLDER}`);
    if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
    await expect(member(page, name!)).toBeVisible();

    await projectRow(page, exactly(name!)).dragTo(page.getByTestId("sidebar-nav-row"));
    await expect(member(page, name!)).toHaveCount(0, { timeout: 15_000 });
    // Outside the folder the row is a first-level one: still its registered name, not its directory.
    await expect(projectRow(page, exactly(name!))).toBeVisible();
    await expect(projectRow(page, exactly(`${name}-dir`))).toHaveCount(0);

    await projectRow(page, exactly(name!)).dragTo(projectRow(page, exactly(FOLDER)));
    await expect(member(page, name!)).toBeVisible({ timeout: 15_000 });
  });

  test("TOPIC-FOLDER-01b: a pinned folder stays open across a reload", async ({ page }) => {
    const key = `project:${pathOf(FOLDER)}`;
    await resetPaneStore(page.request, []);
    await setPins(page, [key]);
    try {
      await page.goto("/");
      const tile = page.locator(`[data-pinned-tile="${key}"]`);
      const inside = page.locator(`[data-pinned-expansion="${key}"] [data-folder-member]`);
      await tile.click();
      await expect(inside).toHaveCount(KIDS.length, { timeout: 15_000 });
      await page.reload();
      await expect(inside).toHaveCount(KIDS.length, { timeout: 15_000 });
      await tile.click();
      await expect(inside).toHaveCount(0);
      await page.reload();
      await expect(tile).toBeVisible({ timeout: 15_000 });
      await expect(inside).toHaveCount(0);
    } finally {
      await setPins(page, []);
    }
  });

  test("TOPIC-FOLDER-01c: a chat waiting inside the folder is among the waiting rows, listed and pinned", async ({ page, request }) => {
    const [kid] = KIDS;
    const chat = await createTopic(request, `waits-${STAMP}`, { projectPath: pathOf(kid!) });
    const topics = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { sessionKey: string }> };
    const sessionKey = topics.topics[chat.id]!.sessionKey;
    const questions = [{ class: "decision", question: "Which branch?", header: "Branch", options: [{ label: "main", description: "" }, { label: "feat", description: "" }], multiSelect: false }];
    try {
      expect((await request.post(`${E2E_BASE}/api/test/streams/partial`, { data: { sessionKey } })).ok()).toBe(true);
      await seedMessage(request, {
        sessionKey,
        role: "assistant",
        content: "I need a choice:",
        toolCalls: [{ id: `ask-${STAMP}`, name: "mcp__topics__ask_user_question", args: { questions }, status: "waiting_for_input", startedAt: Date.now() - 2_000, userInputSchema: { kind: "questions", questions } }],
      });
      // One leg of the ask bridge is enough: it parks the question on the session.
      await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(sessionKey)}/ask-user`, { data: { questions, legMs: 1000 } });
      await resetPaneStore(page.request, []);
      await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
        data: { viewMode: "state", showArchived: false, expandedNodes: [], pinnedItems: [], pinnedLayout: [] },
      });
      await page.goto("/");
      const waiting = page.locator('[data-testid="sidebar-state-section-needs-you"]');
      await expect(waiting.locator('[data-row-name="chat"]')).toHaveText(chat.name, { timeout: 20_000 });

      await setPins(page, [`project:${pathOf(FOLDER)}`]);
      await page.reload();
      await expect(page.locator(`[data-pinned-tile="project:${pathOf(FOLDER)}"]`)).toBeVisible({ timeout: 15_000 });
      // Pressed again until the reloaded page has its attention snapshot.
      await expect(async () => {
        await page.keyboard.press("Meta+j");
        await expect(page.getByText("I need a choice:")).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
    } finally {
      await setPins(page, []);
      await deleteTopic(request, chat.id).catch(() => {});
    }
  });

  test("TOPIC-FOLDER-01d: a folder created while the page is open appears without a reload", async ({ page, request }) => {
    const box = "e2e-folder-late-box";
    const kid = "e2e-folder-late-kid";
    const ids: string[] = [];
    let chatId: string | null = null;
    const register = async (name: string) => {
      const path = `${ROOT}/${name}`;
      mkdirSync(path, { recursive: true });
      const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
      expect(res.status(), await res.text()).toBe(201);
      const { id } = (await res.json()) as { id: string };
      ids.push(id);
      return id;
    };
    try {
      const kidId = await register(kid);
      chatId = (await createTopic(request, `late-${STAMP}`, { projectPath: `${ROOT}/${kid}` })).id;
      await page.goto("/");
      await openSidebar(page);
      await expect(projectRow(page, exactly(kid))).toBeVisible({ timeout: 15_000 });
      await expect(anyRow(page, box)).toHaveCount(0);
      let loads = 0;
      page.on("load", () => { loads++; });

      const boxId = await register(box);
      const merged = await request.patch(`${E2E_BASE}/api/projects/${kidId}`, { data: { parentId: boxId, mergeMode: "accorpa" } });
      expect(merged.ok(), await merged.text()).toBe(true);

      await expect(projectRow(page, exactly(box))).toBeVisible({ timeout: 15_000 });
      const chevron = page.getByTestId(`project-chevron-${box}`);
      if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
      await expect(member(page, kid)).toBeVisible();
      await expect(anyRow(page, kid)).toHaveCount(1);
      expect(loads).toBe(0);
    } finally {
      if (chatId) await deleteTopic(request, chatId).catch(() => {});
      for (const id of [...ids].reverse()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
    }
  });

  test("TOPIC-FOLDER-02b: dropping on a project that only has a worktree merges nothing", async ({ page, request }) => {
    const repo = `${ROOT}/e2e-folder-repo`;
    const tree = `${ROOT}/e2e-folder-tree`;
    const mover = `${ROOT}/e2e-folder-mover`;
    for (const path of [repo, tree, mover]) mkdirSync(path, { recursive: true });
    // A `.git` file under `worktrees/` is what makes a folder a linked worktree to the server.
    writeFileSync(`${tree}/.git`, `gitdir: ${repo}/.git/worktrees/e2e-folder-tree\n`);
    const ids: string[] = [];
    const chats: string[] = [];
    try {
      for (const path of [repo, tree, mover]) {
        const name = path.slice(path.lastIndexOf("/") + 1);
        const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
        expect(res.ok(), await res.text()).toBe(true);
        ids.push(((await res.json()) as { id: string }).id);
      }
      const merged = await request.patch(`${E2E_BASE}/api/projects/${ids[1]}`, { data: { parentId: ids[0], mergeMode: "accorpa" } });
      expect(merged.ok(), await merged.text()).toBe(true);
      for (const path of [repo, mover]) chats.push((await createTopic(request, `drop-${chats.length}-${STAMP}`, { projectPath: path })).id);

      const patches: unknown[] = [];
      page.on("request", (r) => {
        if (r.method() === "PATCH" && r.url().includes("/api/projects/")) patches.push(r.postDataJSON());
      });
      await page.goto("/");
      await openSidebar(page);
      const moving = projectRow(page, exactly("e2e-folder-mover"));
      await moving.dragTo(projectRow(page, exactly("e2e-folder-repo")));
      // A drop that does merge, to wait on: it must be the only one sent.
      await moving.dragTo(projectRow(page, exactly(FOLDER)));
      await expect.poll(() => patches.length).toBeGreaterThan(0);
      expect(patches).toEqual([expect.objectContaining({ parentId: rowIds[FOLDER] })]);
    } finally {
      for (const id of chats) await deleteTopic(request, id).catch(() => {});
      for (const id of [...ids].reverse()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
    }
  });
});

/**
 * The person's own folders: entities with no directory, two levels, order and
 * open/closed on the server.
 */
test.describe("Sidebar folders", () => {
  const BASE = `${ROOT}-own`;
  const projects: Record<string, { id: string; path: string }> = {};

  type Tree = {
    folders: { id: string; name: string; color: string | null; icon: string | null; parentId: string | null; open: boolean }[];
    items: { key: string; folderId: string; position: number }[];
  };
  const api = `${E2E_BASE}/api/sidebar-folders`;

  async function tree(request: APIRequestContext): Promise<Tree> {
    return (await (await request.get(api)).json()) as Tree;
  }

  async function makeFolder(request: APIRequestContext, name: string, extra: { parentId?: string; items?: string[] } = {}): Promise<string> {
    const res = await request.post(api, { data: { name, ...extra } });
    expect(res.status(), await res.text()).toBe(201);
    return ((await res.json()) as { folderId: string }).folderId;
  }

  async function register(request: APIRequestContext, name: string, files: Record<string, string> = {}) {
    const path = `${BASE}/${name}`;
    mkdirSync(path, { recursive: true });
    for (const [file, body] of Object.entries(files)) writeFileSync(`${path}/${file}`, body);
    const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
    expect(res.status(), await res.text()).toBe(201);
    projects[name] = { id: ((await res.json()) as { id: string }).id, path };
    return projects[name]!;
  }

  const key = (name: string) => `project:${projects[name]!.path}`;
  const folderBox = (page: Page, name: string) => page.getByTestId(`sidebar-folder-${name}`);
  const head = (page: Page, name: string) => page.getByTestId(`folder-toggle-${name}`);
  /** A project drawn inside a folder, directly or in a folder of it. */
  const within = (page: Page, folder: string, project: string) => folderBox(page, folder).locator(`[data-folder-member="${project}"]`);
  const KEPT = ["e2e-own-one", "e2e-own-two", "e2e-own-three"];

  async function open(page: Page) {
    await page.goto("/");
    const section = page.getByRole("button", { name: /sezione Progetti/ });
    if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  }

  test.beforeAll(async ({ request }) => {
    for (const name of KEPT) await register(request, name, { "README.md": `# ${name}\n` });
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    // Every case starts with no folder, and the three projects pinned nowhere.
    for (const folder of (await tree(page.request)).folders) await page.request.delete(`${api}/${folder.id}`);
    await setPins(page, []);
    // A project with nothing open has no row of its own: one chat each gives it one.
    for (const name of KEPT) await createTopic(page.request, `own-${name}-${STAMP}`, { projectPath: projects[name]!.path });
  });

  test.afterAll(async ({ request }) => {
    for (const folder of (await tree(request)).folders) await request.delete(`${api}/${folder.id}`).catch(() => {});
    for (const { id } of Object.values(projects)) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
    removeTmpDir(BASE);
  });

  test("TOPIC-FOLDER-03: a folder is made from a project's menu, with no directory", async ({ page }) => {
    const [one] = KEPT;
    const count = async () => ((await (await page.request.get(`${E2E_BASE}/api/projects`)).json()) as { projects: unknown[] }).projects.length;
    const before = await count();
    await open(page);
    await projectRow(page, exactly(one!)).click({ button: "right" });
    await page.getByTestId("folder-new").click();
    await page.getByTestId("folder-dialog-name").fill("e2e-made");
    await page.getByTestId("folder-dialog-save").click();
    await expect(within(page, "e2e-made", one!)).toBeVisible();
    await expect(anyRow(page, one!)).toHaveCount(1);
    expect(await count()).toBe(before);
    // Every move can be undone from its notice.
    await page.getByRole("button", { name: "Annulla" }).click();
    await expect(folderBox(page, "e2e-made")).toHaveCount(0);
    await expect(projectRow(page, exactly(one!))).toBeVisible();
  });

  test("TOPIC-FOLDER-04b: a new folder starts with no colour, and takes the one the person picks", async ({ page }) => {
    const names = ["e2e-hue-none", "e2e-hue-picked"];
    await open(page);
    for (const [i, name] of names.entries()) {
      await projectRow(page, exactly(KEPT[i]!)).click({ button: "right" });
      await page.getByTestId("folder-new").click();
      await page.getByTestId("folder-dialog-name").fill(name);
      const swatches = page.getByTestId("folder-dialog").getByRole("radiogroup", { name: "Colore" });
      await expect(swatches.getByRole("radio", { name: "Nessun colore" })).toBeChecked();
      if (i === 1) await swatches.getByRole("radio").nth(3).click();
      await page.getByTestId("folder-dialog-save").click();
      await expect(folderBox(page, name)).toBeVisible();
    }
    const color = async (name: string) => (await tree(page.request)).folders.find((f) => f.name === name)?.color;
    await expect.poll(() => color(names[1]!)).toMatch(/^#/);
    expect(await color(names[0]!)).toBeNull();
  });

  test("TOPIC-FOLDER-03n: a folder wears the drawing picked for it, then the real icon of a project inside", async ({ page }) => {
    const [one] = KEPT;
    writeFileSync(`${projects[one!]!.path}/favicon.svg`, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#0a0"/></svg>');
    const id = await makeFolder(page.request, "e2e-signed", { items: [`project:${projects[one!]!.path}`] });
    await open(page);
    const stored = async () => (await tree(page.request)).folders.find((f) => f.id === id)?.icon;
    const pick = async (name: string | RegExp) => {
      await head(page, "e2e-signed").click({ button: "right" });
      await page.getByTestId("folder-edit").click();
      await page.getByTestId("folder-dialog-icons").getByRole("radio", { name }).click();
      await page.getByTestId("folder-dialog-save").click();
    };
    const sign = head(page, "e2e-signed").locator('[data-row-glyph-slot="folder"]');
    await pick("Tavolozza");
    await expect.poll(stored).toBe("glyph:palette");
    await expect(sign.locator("svg.lucide-palette")).toBeVisible();
    await pick(/^Logo di /);
    await expect.poll(stored).toBe(`project:${projects[one!]!.id.slice(0, 8)}`);
    await expect(sign.locator("img")).toBeVisible();
  });

  test("TOPIC-FOLDER-03b: a folder goes inside a folder, and a third level is refused", async ({ page }) => {
    const top = await makeFolder(page.request, "e2e-top");
    await makeFolder(page.request, "e2e-other");
    await open(page);
    await head(page, "e2e-other").dragTo(head(page, "e2e-top"));
    await expect(folderBox(page, "e2e-top").getByTestId("sidebar-folder-e2e-other")).toBeVisible();

    await head(page, "e2e-other").click({ button: "right" });
    const menu = page.getByTestId("folder-menu");
    await expect(menu.getByTestId("folder-edit")).toBeVisible();
    await expect(menu.getByTestId("folder-new")).toHaveCount(0);
    await page.keyboard.press("Escape");

    const inner = (await tree(page.request)).folders.find((f) => f.name === "e2e-other")!;
    expect(inner.parentId).toBe(top);
    const third = await page.request.post(api, { data: { name: "e2e-third", parentId: inner.id } });
    expect(third.status()).toBe(409);
    const cycle = await page.request.post(`${api}/move`, { data: { ref: { folder: top }, folderId: inner.id } });
    expect(cycle.status()).toBe(409);
  });

  /** A folder with a project and, inside, a folder with another project. */
  async function makeWrapped(request: APIRequestContext) {
    const [one, two] = KEPT.map((name) => `project:${projects[name]!.path}`);
    const top = await makeFolder(request, "e2e-wrap", { items: [one!] });
    await makeFolder(request, "e2e-wrap-in", { parentId: top, items: [two!] });
  }

  for (const [where, size] of [["a desktop", { width: 1360, height: 860 }], ["a phone", { width: 390, height: 844 }]] as const) {
    test(`TOPIC-FOLDER-03l: an open folder wraps what it holds, at both levels, on ${where}`, async ({ page }) => {
      const [one, two] = KEPT;
      await makeWrapped(page.request);
      await page.setViewportSize(size);
      await open(page);
      await expect(within(page, "e2e-wrap-in", two!)).toBeVisible();

      /** The card drawn right around a folder's header: how much it paints, and what it leaves outside, of the
       *  projects it holds (looked up on the whole page) and of every row drawn for the folder. */
      const card = (folder: string, members: string[]) => page.evaluate(([f, names]) => {
        const root = document.querySelector(`[data-testid="sidebar-folder-${f}"]`)!;
        const box = root.querySelector("[data-sidebar-folder-head]")!.parentElement!;
        const own = box.getBoundingClientRect();
        const inside = (e: Element) => {
          const r = e.getBoundingClientRect();
          return r.height > 0 && r.top >= own.top - 0.5 && r.bottom <= own.bottom + 0.5 && r.left >= own.left - 0.5 && r.right <= own.right + 0.5;
        };
        const ground = getComputedStyle(box, "::before");
        return {
          painted: ground.content !== "none" && ground.backgroundColor !== "rgba(0, 0, 0, 0)" ? Number(ground.opacity) : 0,
          outside: [
            ...names.filter((n) => { const e = document.querySelector(`[data-testid="project-toggle-${n}"]`); return !e || !inside(e); }),
            ...[...root.querySelectorAll(".row-card")].filter((e) => e.getClientRects().length > 0 && !inside(e)).map((e) => e.textContent?.trim()),
          ],
        };
      }, [folder, members] as const);
      await expect.poll(() => card("e2e-wrap", [one!, two!])).toEqual({ painted: 1, outside: [] });
      await expect.poll(() => card("e2e-wrap-in", [two!])).toEqual({ painted: 1, outside: [] });

      // At any depth the ends of the rows stand on one line: a box inside a box moved its times off the others.
      const ends = () => page.evaluate(() => {
        // Where a row's own room ends: its pills or its time stand flush there (sidebar-state-by-name.spec.ts).
        const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="sidebar-folder-e2e-wrap"] .row-card:has(> .row-end)')].filter((e) => e.getClientRects().length > 0);
        const at = rows.map((e) => { const cs = getComputedStyle(e); return Math.round((e.getBoundingClientRect().right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth)) * 10) / 10; });
        return { rows: at.length >= 4, lines: new Set(at).size };
      });
      await expect.poll(ends).toEqual({ rows: true, lines: 1 });

      // Shut, the inner one keeps its card, where it was: a fold changes only the height.
      const head = page.getByTestId("sidebar-folder-e2e-wrap-in").locator("[data-sidebar-folder-head]");
      const was = (await head.boundingBox())!;
      await page.getByTestId("folder-toggle-e2e-wrap-in").click();
      await expect(within(page, "e2e-wrap-in", two!)).toHaveCount(0);
      expect((await card("e2e-wrap-in", [])).painted).toBe(1);
      expect(await head.boundingBox()).toEqual(was);
    });
  }

  test("TOPIC-FOLDER-04a: inside a green folder what has no colour is grey, and covers the green", async ({ page }) => {
    const [one, two] = KEPT;
    const top = await makeFolder(page.request, "e2e-green", { items: [key(one!)] });
    await makeFolder(page.request, "e2e-plain", { parentId: top, items: [key(two!)] });
    expect((await page.request.patch(`${E2E_BASE}/api/sidebar-folders/${top}`, { data: { color: "#10b981" } })).ok()).toBe(true);
    await open(page);
    await expect(within(page, "e2e-plain", two!)).toBeVisible();
    /** What the ground of the box around a header paints over black and over white: the same only if nothing comes through. */
    const ground = (head: string) => page.locator(head).first().evaluate((el) => {
      const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d")!;
      const color = getComputedStyle(el.closest("[data-nested-shell]")!, "::before").backgroundColor;
      return ["#000", "#fff"].map((under) => { for (const c of [under, color]) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); } return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)]; });
    });
    const folder = '[data-testid="sidebar-folder-e2e-plain"] [data-sidebar-folder-head]';
    for (const head of [folder, `[data-testid="project-toggle-${one}"]`, `[data-testid="project-toggle-${two}"]`]) {
      const [black, white] = await ground(head);
      expect(black, head).toEqual(white);
      expect(Math.max(...black!) - Math.min(...black!), `${head} is grey`).toBeLessThan(6);
    }
    // Grey in grey: one step, or the two levels read as one.
    expect(await ground(folder)).not.toEqual(await ground(`[data-testid="project-toggle-${two}"]`));
  });

  for (const colorScheme of ["light", "dark"] as const) test(`TOPIC-FOLDER-04c: the row in front is no grey of a card, in ${colorScheme}`, async ({ page }) => {
    const [one, two] = KEPT;
    const top = await makeFolder(page.request, "e2e-front", { items: [key(one!)] });
    await makeFolder(page.request, "e2e-front-in", { parentId: top, items: [key(two!)] });
    await page.emulateMedia({ colorScheme });
    await open(page);
    await within(page, "e2e-front", one!).getByTestId(`project-toggle-${one}`).click();
    await page.mouse.move(900, 600);
    /** The lightness each ground shows, 0 to 255: the front row on its card, then the three greys. */
    const seen = () => page.evaluate(([front, inner, deep]) => {
      const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d")!;
      const at = (...colors: string[]) => { for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); } return ctx.getImageData(0, 0, 1, 1).data[1]!; };
      const ground = (el: Element) => getComputedStyle(el, "::before").backgroundColor;
      const card = (sel: string) => document.querySelector(sel)!.closest("[data-nested-shell], [data-project-shell]")!;
      const column = getComputedStyle(document.documentElement).getPropertyValue("--chrome-solid");
      const row = document.querySelector(front!)!.closest(".row-card")!;
      const mine = at(column, ground(card(front!)), getComputedStyle(row).backgroundColor);
      return Math.min(...[at(column, ground(card(inner!).parentElement!.closest("[data-project-shell]")!)), at(ground(card(inner!))), at(ground(card(deep!)))].map((v) => Math.abs(v - mine)));
    }, [`[data-testid="project-toggle-${one}"]`, '[data-testid="sidebar-folder-e2e-front-in"] [data-sidebar-folder-head]', `[data-testid="project-toggle-${two}"]`]);
    await expect.poll(seen).toBeGreaterThan(15);
  });

  test("TOPIC-FOLDER-03p: an open folder is washed with its own colour, and one with none stays grey", async ({ page }) => {
    const colors = { "e2e-wash-red": "#ff0000", "e2e-wash-blue": "#0000ff", "e2e-wash-none": null };
    for (const [name, color] of Object.entries(colors)) {
      const id = await makeFolder(page.request, name);
      if (color) expect((await page.request.patch(`${E2E_BASE}/api/sidebar-folders/${id}`, { data: { color } })).ok()).toBe(true);
    }
    await open(page);
    /** The ground's red, green and blue as painted on white, alpha included. */
    const ground = (name: string) => page.evaluate((n) => {
      const box = document.querySelector(`[data-testid="sidebar-folder-${n}"] [data-sidebar-folder-head]`)!.parentElement!;
      const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d")!;
      for (const c of ["#fff", getComputedStyle(box, "::before").backgroundColor]) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
      return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)] as [number, number, number];
    }, name);
    for (const name of Object.keys(colors)) await expect(folderBox(page, name)).toBeVisible();
    const [red, blue, none] = await Promise.all(Object.keys(colors).map(ground));
    expect(red![0] - red![2], "the red folder leans red").toBeGreaterThan(15);
    expect(blue![2] - blue![0], "the blue folder leans blue").toBeGreaterThan(15);
    expect(Math.max(...none!) - Math.min(...none!), "no colour, plain grey").toBeLessThan(4);
  });

  for (const [where, size] of [["a desktop", { width: 1440, height: 900 }], ["a phone", { width: 375, height: 812 }]] as const) {
    test(`TOPIC-FOLDER-03o: a chat between two projects is drawn as their sibling, at both levels, on ${where}`, async ({ page, request }) => {
      const [one, two, three] = KEPT;
      const chats = [await createTopic(request, `own-sibling-${STAMP}`), await createTopic(request, `own-sibling-in-${STAMP}`)];
      try {
        const top = await makeFolder(request, "e2e-mixed", { items: [key(one!), chats[0]!.id, key(two!)] });
        await makeFolder(request, "e2e-mixed-in", { parentId: top, items: [key(three!), chats[1]!.id] });
        await page.setViewportSize(size);
        await open(page);
        /** Where a row's box starts and ends, and where its name starts. */
        const measure = (entry: string) => page.locator(`[data-folder-entry="${entry}"]`).evaluate((el) => {
          const row = el.querySelector(".row-card")!;
          const box = row.getBoundingClientRect();
          const name = row.querySelector("[data-row-name]")!.getBoundingClientRect();
          return [box.left, box.right, name.left].map(Math.round);
        });
        // Not the first project: a case above gives it an icon, and its name starts after it.
        for (const [project, chat] of [[two, chats[0]], [three, chats[1]]] as const) {
          await expect(page.locator(`[data-folder-entry="${chat!.id}"]`)).toBeVisible();
          await expect.poll(async () => [await measure(chat!.id), await measure(key(project!))].map(String)).toEqual(Array(2).fill(String(await measure(key(project!)))));
        }
      } finally {
        for (const chat of chats) await deleteTopic(request, chat.id).catch(() => {});
      }
    });
  }

  test("TOPIC-FOLDER-03c: a project with an archived worktree goes into a folder", async ({ page }) => {
    const repo = await register(page.request, "e2e-own-repo", { "README.md": "# repo\n" });
    const linked = await register(page.request, "e2e-own-tree", { ".git": `gitdir: ${repo.path}/.git/worktrees/e2e-own-tree\n` });
    const merged = await page.request.patch(`${E2E_BASE}/api/projects/${linked.id}`, { data: { parentId: repo.id, mergeMode: "accorpa" } });
    expect(merged.ok(), await merged.text()).toBe(true);
    expect((await page.request.post(`${E2E_BASE}/api/projects/${linked.id}/archive`)).ok()).toBe(true);
    await createTopic(page.request, `own-repo-${STAMP}`, { projectPath: repo.path });
    await makeFolder(page.request, "e2e-box");

    await open(page);
    await projectRow(page, exactly("e2e-own-repo")).click({ button: "right" });
    await page.getByTestId("folder-move").click();
    await page.getByTestId("folder-move-choices").getByRole("menuitem", { name: "e2e-box" }).click();
    await expect(within(page, "e2e-box", "e2e-own-repo")).toBeVisible();
  });

  test("TOPIC-FOLDER-03d: order by hand and open or closed are found from a second browser", async ({ page, browser }) => {
    const [one, two, three] = KEPT;
    await makeFolder(page.request, "e2e-order", { items: KEPT.map(key) });
    await makeFolder(page.request, "e2e-shut");
    await open(page);
    const names = (p: Page) => folderBox(p, "e2e-order").locator("[data-folder-member]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-folder-member")));
    await expect.poll(() => names(page)).toEqual([one, two, three]);

    await projectRow(page, exactly(three!)).dragTo(projectRow(page, exactly(one!)), { targetPosition: { x: 40, y: 4 } });
    await expect.poll(() => names(page)).toEqual([three, one, two]);
    await head(page, "e2e-shut").click();
    await expect(head(page, "e2e-shut")).toHaveAttribute("aria-expanded", "false");
    await expect.poll(async () => (await tree(page.request)).folders.find((f) => f.name === "e2e-shut")!.open).toBe(false);

    // A second context has no local storage of the first: what it shows, the server holds.
    const other = await browser.newContext();
    try {
      const second = await other.newPage();
      await open(second);
      await expect.poll(() => names(second)).toEqual([three, one, two]);
      await expect(head(second, "e2e-shut")).toHaveAttribute("aria-expanded", "false");
      await expect(head(second, "e2e-order")).toHaveAttribute("aria-expanded", "true");
    } finally {
      await other.close();
    }
  });

  test("TOPIC-FOLDER-03e: a pinned project is also in its folder", async ({ page }) => {
    const [one] = KEPT;
    await makeFolder(page.request, "e2e-pins", { items: [key(one!)] });
    await setPins(page, [key(one!)]);
    try {
      await open(page);
      await expect(page.locator(`[data-pinned-tile="${key(one!)}"]`)).toBeVisible();
      await expect(within(page, "e2e-pins", one!)).toBeVisible();
    } finally {
      await setPins(page, []);
    }
  });

  test("TOPIC-FOLDER-03f: deleting a folder leaves its projects, one level up", async ({ page }) => {
    const [one, two] = KEPT;
    const top = await makeFolder(page.request, "e2e-keep");
    await makeFolder(page.request, "e2e-gone", { parentId: top, items: [key(one!), key(two!)] });
    await open(page);
    await head(page, "e2e-gone").click({ button: "right" });
    await page.getByTestId("folder-delete").click();
    await page.getByRole("button", { name: "Elimina cartella" }).click();
    await expect(folderBox(page, "e2e-gone")).toHaveCount(0);
    await expect(within(page, "e2e-keep", one!)).toBeVisible();
    await expect(within(page, "e2e-keep", two!)).toBeVisible();
    for (const name of [one!, two!]) expect((await page.request.get(`${E2E_BASE}/api/projects/${projects[name]!.id}`)).status()).toBe(200);
  });

  test("TOPIC-FOLDER-03g: a chat with no project goes in, a shut folder counts it, dragging takes it out", async ({ page, request }) => {
    const chat = await createTopic(request, `own-loose-${STAMP}`);
    const topics = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { sessionKey: string }> };
    const sessionKey = topics.topics[chat.id]!.sessionKey;
    const questions = [{ class: "decision", question: "Which one?", header: "Pick", options: [{ label: "a", description: "" }, { label: "b", description: "" }], multiSelect: false }];
    try {
      expect((await request.post(`${E2E_BASE}/api/test/streams/partial`, { data: { sessionKey } })).ok()).toBe(true);
      await seedMessage(request, {
        sessionKey,
        role: "assistant",
        content: "I need a choice:",
        toolCalls: [{ id: `ask-own-${STAMP}`, name: "mcp__topics__ask_user_question", args: { questions }, status: "waiting_for_input", startedAt: Date.now() - 2_000, userInputSchema: { kind: "questions", questions } }],
      });
      await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(sessionKey)}/ask-user`, { data: { questions, legMs: 1000 } });
      const top = await makeFolder(request, "e2e-wait");
      await makeFolder(request, "e2e-wait-in", { parentId: top, items: [chat.id] });
      await open(page);
      const row = folderBox(page, "e2e-wait-in").locator(`[data-folder-entry="${chat.id}"]`);
      await expect(row).toBeVisible();

      // The shape of every row (LAYOUT-47, LAYOUT-48): the arrow first, and the whole row in the colour of its state
      // once shut; open, it stays plain and keeps the number.
      const header = folderBox(page, "e2e-wait").locator("[data-sidebar-folder-head]").first();
      const end = header.getByTestId("row-end");
      await expect(end).toHaveAttribute("data-row-state", "needs-you", { timeout: 20_000 });
      await expect(end).not.toHaveAttribute("data-fill", /./);
      await expect(header.locator("[data-fold-arrow]")).toHaveCount(1);
      await head(page, "e2e-wait").click();
      await expect(folderBox(page, "e2e-wait").getByTestId("folder-waiting")).toHaveText("1", { timeout: 20_000 });
      await expect(end).toHaveAttribute("data-fill", "needs-you");
      await head(page, "e2e-wait").click();

      await row.locator("[draggable=true]").first().dragTo(page.getByTestId("sidebar-nav-row"));
      await expect(row).toHaveCount(0);
      await expect.poll(async () => (await tree(request)).items).toEqual([]);
    } finally {
      await deleteTopic(request, chat.id).catch(() => {});
    }
  });

  test("TOPIC-FOLDER-03k: a shut folder says how many of its chats work", async ({ page, request }) => {
    const chat = await createTopic(request, `own-busy-${STAMP}`);
    const second = await createTopic(request, `own-busy-too-${STAMP}`);
    try {
      await makeFolder(request, "e2e-busy", { items: [chat.id, second.id] });
      const ws = await interceptWebSocket(page);
      await open(page);
      const header = folderBox(page, "e2e-busy").locator("[data-sidebar-folder-head]");
      await expect(header).toBeVisible();
      await head(page, "e2e-busy").click();
      await expect(head(page, "e2e-busy")).toHaveAttribute("aria-expanded", "false");
      ws.send(attentionUpdated(`topic:${chat.id}`, { state: "working" }));
      // The moving mark by its name says it: alone for one, with the number from two on.
      await expect(header.getByTestId("row-state")).toHaveAttribute("data-state", "working");
      await expect(header.getByTestId("row-state")).toHaveText("");
      await expect(header.getByTestId("row-end")).toHaveAttribute("data-row-state", "working");
      ws.send(attentionUpdated(`topic:${second.id}`, { state: "working" }));
      await expect(header.getByTestId("row-state")).toHaveText("2");
      await expect(header.getByTestId("row-state")).toHaveAccessibleName("2 al lavoro");
      // Open, its rows say it themselves and the header repeats it more quietly.
      await head(page, "e2e-busy").click();
      await expect(header.getByTestId("row-working")).toHaveText("2");
      await expect(header.getByTestId("row-working")).toHaveAttribute("data-quiet", "true");
      await expect(header.getByTestId("row-end")).toHaveAttribute("data-row-state", "still");
    } finally {
      await deleteTopic(request, second.id).catch(() => {});
      await deleteTopic(request, chat.id).catch(() => {});
    }
  });

  test("TOPIC-FOLDER-03h: command K finds a folder and says where a project is", async ({ page }) => {
    const [one] = KEPT;
    await makeFolder(page.request, "e2e-findme", { items: [key(one!)] });
    await open(page);
    await expect(folderBox(page, "e2e-findme")).toBeVisible();
    await page.keyboard.press("Meta+k");
    const field = page.getByPlaceholder("Scrivi, cerca, incolla");
    await field.fill("e2e-findme");
    await expect(page.getByRole("option", { name: /e2e-findme.*Cartella/ }).first()).toBeVisible();
    await field.fill(one!);
    await expect(page.getByRole("option", { name: new RegExp(`${one}.*In «e2e-findme»`) }).first()).toBeVisible();
  });

  for (const [where, size] of [["a closed column", { width: 1360, height: 860 }], ["a phone", { width: 390, height: 844 }]] as const) {
    test(`TOPIC-FOLDER-03i: Enter on a folder of command K shows it, from ${where}`, async ({ page }) => {
      const [one] = KEPT;
      await makeFolder(page.request, "e2e-hidden-away", { items: [key(one!)] });
      await page.setViewportSize(size);
      await open(page);
      // Shut by hand: with nothing open, a phone starts on the column too.
      await expect(folderBox(page, "e2e-hidden-away")).toBeInViewport();
      await page.keyboard.press("Meta+b");
      await expect(folderBox(page, "e2e-hidden-away")).not.toBeInViewport();
      await page.keyboard.press("Meta+k");
      await page.getByPlaceholder("Scrivi, cerca, incolla").fill("e2e-hidden-away");
      await expect(page.getByRole("option", { name: /e2e-hidden-away.*Cartella/ }).first()).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(folderBox(page, "e2e-hidden-away")).toBeInViewport();
    });
  }

  test("TOPIC-FOLDER-03j: a folder is pinned from its menu, and its tile opens it", async ({ page }) => {
    const [one] = KEPT;
    const id = await makeFolder(page.request, "e2e-pinned", { items: [key(one!)] });
    await open(page);
    await head(page, "e2e-pinned").click({ button: "right" });
    await page.getByTestId("folder-pin").click();
    const tile = page.locator(`[data-pinned-tile="folder:${id}"]`);
    await expect(tile).toBeVisible();
    await head(page, "e2e-pinned").click();
    await expect(head(page, "e2e-pinned")).toHaveAttribute("aria-expanded", "false");
    await tile.click();
    await expect(head(page, "e2e-pinned")).toHaveAttribute("aria-expanded", "true");
    // Unpinned, the folder stays where it is.
    await tile.click({ button: "right" });
    await page.getByTestId("pin-toggle-item").click();
    await expect(tile).toHaveCount(0);
    await expect(within(page, "e2e-pinned", one!)).toBeVisible();
  });

  test("PROJECT-FILING-01: a parent with no folder is drawn where its merged project is filed", async ({ page, request }, testInfo) => {
    const child = await register(request, "e2e-filed-scope");
    const parent = await register(request, "e2e-filed-art");
    const link = async (mergeMode: "accorpa" | "separa") => {
      const res = await request.patch(`${E2E_BASE}/api/projects/${child.id}`, { data: { parentId: parent.id, mergeMode } });
      expect(res.ok(), await res.text()).toBe(true);
    };
    await makeFolder(request, "e2e-lab", { items: [key("e2e-filed-scope")] });
    const stored = (await tree(request)).items;
    await link("accorpa");
    await open(page);
    await expect(within(page, "e2e-lab", "e2e-filed-art")).toBeVisible();
    await page.getByTestId("project-chevron-e2e-filed-art").click();
    await expect(within(page, "e2e-lab", "e2e-filed-scope")).toBeVisible();
    const body = await page.locator('[aria-label="Topics sidebar"]').first().screenshot({ path: testInfo.outputPath("merged-parent-in-folder.png") });
    await testInfo.attach("merged-parent-in-folder", { body, contentType: "image/png" });
    expect((await tree(request)).items).toEqual(stored);

    await link("separa");
    await expect(within(page, "e2e-lab", "e2e-filed-scope")).toBeVisible();
    await expect(within(page, "e2e-lab", "e2e-filed-art")).toHaveCount(0);
    expect((await tree(request)).items).toEqual(stored);
  });
});
