/**
 * THE NAME HAS ALL THE ROOM BEFORE ITS PILLS: a project in a folder is cut only
 * when it reaches them, the pills end on one line whatever the names, and under
 * the pointer or the keyboard the commands move nothing: the circle has a lane
 * of its own before the pills, the end of a long name fades under the «+».
 *
 * @covers LAYOUT-46, LAYOUT-47, TOPIC-FOLDER-03
 */
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { projectIdForPath } from "../../shared/board";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 120_000 });

/** One letter longer at a time, so on any font one of them ends inside the room the commands had. */
const LADDER = Array.from({ length: 16 }, (_, i) => `orto-${"botanico-di-pietra".slice(0, i + 3)}`);
const TIMED = "ricette-della-nonna-e-altre-storie";
const FOLDER = "Studio";
const SHUT = "Lavori della casa in campagna e altro";
/** The gap between a name and its first pill, and a letter's worth of rounding. */
/** The lane of the circle, kept before the pills of a row that has one. */
const LANE = 20;
const GAP = 8.5;

let root = "";
const cards: [string, string][] = [];
const folders: string[] = [];
let chat = "";

test.beforeAll(async ({ request }) => {
  root = canonicalTmpDir("e2e-name-room");
  await resetPaneStore(request, []);
  const items: string[] = [];
  for (const name of [...LADDER, TIMED, "dispensa"]) {
    const path = `${root}/${name}`;
    mkdirSync(path, { recursive: true });
    const made = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: name, path } });
    expect(made.ok(), await made.text()).toBe(true);
    if (name === TIMED) chat = (await createTopic(request, "Pane e lievito", { projectPath: path })).id;
    await seedProjectPane(request, path);
    if (name === TIMED) await seedProjectInnerChats(request, path, [chat]);
    const board = projectIdForPath(path);
    const card = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: "Rivedere la pagina", status: "review" } });
    expect(card.ok(), await card.text()).toBe(true);
    cards.push([board, ((await card.json()) as { id: string }).id]);
    items.push(`project:${path}`);
  }
  for (const [name, held] of [[FOLDER, items.slice(0, -1)], [SHUT, items.slice(-1)]] as const) {
    const res = await request.post(`${E2E_BASE}/api/sidebar-folders`, { data: { name, items: held } });
    expect(res.status(), await res.text()).toBe(201);
    folders.push(((await res.json()) as { folderId: string }).folderId);
    if (name === SHUT) expect((await request.patch(`${E2E_BASE}/api/sidebar-folders/${folders.at(-1)!}`, { data: { open: false } })).ok()).toBe(true);
  }
});
test.afterAll(async ({ request }) => {
  for (const id of folders) await request.delete(`${E2E_BASE}/api/sidebar-folders/${id}`).catch(() => {});
  for (const [board, id] of cards) await deleteTask(request, board, id).catch(() => {});
  if (chat) await deleteTopic(request, chat).catch(() => {});
  removeTmpDir(root);
});

const toggle = (page: Page, name: string) => page.getByTestId(`project-toggle-${name}`);

/** Every folder and project drawn: what of its name is read, where its pill stands, the room after it, its commands in sight. */
const rows = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="sidebar-folders"] .row-head')].map((row) => {
  const name = row.querySelector<HTMLElement>("[data-row-name]")!;
  const pill = row.querySelector(".row-counts")?.getBoundingClientRect();
  const time = row.querySelector<HTMLElement>(".row-end-time");
  const at = (v: number) => Math.round(v * 10) / 10;
  return {
    name: name.textContent!, cut: name.scrollWidth - name.clientWidth, width: at(name.getBoundingClientRect().width), nameEnd: at(name.getBoundingClientRect().right),
    top: at(row.getBoundingClientRect().top), pill: pill ? at(pill.left) : null, pillEnd: pill ? at(pill.right) : null,
    out: [...row.querySelectorAll(".row-count")].some((p) => getComputedStyle(p).opacity !== "1"), lane: parseFloat(getComputedStyle(row).getPropertyValue("--lane")) > 0,
    timed: !!time?.textContent && time.getClientRects().length > 0,
    commands: [...row.querySelectorAll(".row-actions, .row-add")].filter((c) => getComputedStyle(c).opacity === "1")
      .flatMap((c) => [...c.querySelectorAll("button")]).map((b) => b.getBoundingClientRect()).map((c) => [at(c.left), at(c.right)] as const),
  };
}));
type Row = Awaited<ReturnType<typeof rows>>[number];
/** What no pointer may move. */
const placed = ({ name, top, width, nameEnd, pill, pillEnd }: Row) => ({ name, top, width, nameEnd, pill, pillEnd });

/** `row` shows `n` commands and nothing of it moved: the circle in its lane before the pills, the «+» before the lane. */
function expectClear(rest: Row, row: Row, n: number, how: string): void {
  const at = `«${row.name}», ${how}`;
  expect(row.commands.length, `${at}: its commands`).toBe(n);
  expect(placed(row), `${at}: the row moved`).toEqual(placed(rest));
  const ends = row.commands.map(([, right]) => right).sort((a, b) => a - b);
  expect(row.out, `${at}: a pill went out`).toBe(false);
  expect(ends.at(-1)!, `${at}: the circle over a pill`).toBeLessThanOrEqual(row.pill! + 0.1);
  for (const right of ends.slice(0, -1)) expect(right, `${at}: the «+» in the lane of the circle`).toBeLessThanOrEqual(row.pill! - LANE + 0.1);
}

for (const width of [256, 288]) {
  test(`LAYOUT-46: in a folder a name takes the empty room before losing a letter, and the pointer moves nothing (${width})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript(([sidebarWidth, closed]) => {
      localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth }));
      // The app unfolds the project of an open tab by itself, at any moment, unless this device remembers it shut.
      localStorage.setItem("topics-project-folders", JSON.stringify({ [closed]: false }));
    }, [width, `project:${root}/${TIMED}`] as const);
    await goToApp(page);
    await expect(toggle(page, TIMED)).toBeVisible({ timeout: 20_000 });
    // The others have no chat: no arrow, and they count as open, with the «+» beside the circle.
    await expect(page.getByTestId(`project-chevron-${TIMED}`)).toHaveAttribute("aria-expanded", "false");
    await page.mouse.move(900, 700);
    await expect.poll(async () => (await rows(page)).filter((r) => r.pill !== null).length, { timeout: 20_000 }).toBe(LADDER.length + 3);
    const rest = await rows(page);
    console.log(`name-room ${width} ${JSON.stringify(rest.map((r) => [r.name, r.cut, r.nameEnd, r.pill]))}`);
    const ladder = rest.filter((r) => LADDER.includes(r.name));

    // Cut only where it reaches its pill.
    expect(rest.filter((r) => r.cut > 0 && r.pill! - r.nameEnd > GAP + (r.lane ? LANE : 0)).map((r) => [r.name, r.nameEnd, r.pill]), "cut with room before the pill").toEqual([]);
    expect(rest.filter((r) => r.pill !== null && r.pill - r.nameEnd < 5.9).map((r) => r.name), "a name with no air before its pill").toEqual([]);
    expect(rest.filter((r) => r.timed).map((r) => r.name), "a time beside the pills").toEqual([]);
    // Short or long, folder or project: one line of pills, to the half pixel.
    const line = rest.filter((r) => r.pillEnd !== null).map((r) => r.pillEnd!);
    expect(Math.max(...line) - Math.min(...line), "one line of pills").toBeLessThanOrEqual(0.5);
    // A ladder this long has whole names and cut ones at either width.
    const whole = ladder.filter((r) => r.cut <= 0);
    expect(whole.length).toBeGreaterThan(1);
    expect(rest.find((r) => r.name === SHUT)!.cut).toBeGreaterThan(0);

    // A short name, the longest whole one, the longest of all, and a shut project.
    const seen = async (name: string) => (await rows(page)).find((r) => r.name === name)!;
    for (const { name } of [whole[0]!, whole.at(-1)!, ladder.at(-1)!, rest.find((r) => r.name === TIMED)!]) {
      for (const how of ["pointer", "keyboard"] as const) {
        // A row drawn again loses the hover until the pointer moves: asked again until it holds.
        await expect(async () => {
          await page.mouse.move(900, 700);
          await (how === "pointer" ? toggle(page, name).hover() : toggle(page, name).focus());
          await expect.poll(async () => (await seen(name)).commands.length, { timeout: 1_000 }).toBeGreaterThan(0);
        }).toPass({ timeout: 10_000 });
        const now = await rows(page);
        const others = (list: Row[]) => list.filter((r) => r.name !== name);
        expect(others(now), `«${name}», ${how}: another row moved`).toEqual(others(rest));
        expectClear(rest.find((r) => r.name === name)!, now.find((r) => r.name === name)!, name === TIMED ? 1 : 2, how);
      }
      await toggle(page, name).blur();
    }
  });
}
