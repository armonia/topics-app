/**
 * THE ROOM AT THE END OF A ROW GIVES WAY TO THE NAME: a project in a folder is
 * cut only when nothing but the room of its circle is left, its pill stays in
 * the column while the name fits, and under the pointer or the keyboard the
 * commands cover nothing and move nothing.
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
/** The room the pills' column keeps at its right, and the least a project keeps for its circle. */
const COLUMN = 48;
const CIRCLE = 18;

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
  }
});
test.afterAll(async ({ request }) => {
  for (const id of folders) await request.delete(`${E2E_BASE}/api/sidebar-folders/${id}`).catch(() => {});
  for (const [board, id] of cards) await deleteTask(request, board, id).catch(() => {});
  if (chat) await deleteTopic(request, chat).catch(() => {});
  removeTmpDir(root);
});

const toggle = (page: Page, name: string) => page.getByTestId(`project-toggle-${name}`);

async function shut(page: Page, testId: string): Promise<void> {
  const arrow = page.getByTestId(testId);
  await expect(async () => {
    if ((await arrow.getAttribute("aria-expanded")) === "true") await arrow.click();
    await expect(arrow).toHaveAttribute("aria-expanded", "false", { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

/** Every folder and project drawn: what of its name is read, where its pill stands, the room after it, its commands in sight. */
const rows = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="sidebar-folders"] .row-head')].map((row) => {
  const name = row.querySelector<HTMLElement>("[data-row-name]")!;
  const pill = row.querySelector(".row-counts")?.getBoundingClientRect();
  const end = row.querySelector(":scope > .row-end")!.getBoundingClientRect();
  const time = row.querySelector<HTMLElement>(".row-end-time")!;
  const at = (v: number) => Math.round(v * 10) / 10;
  return {
    name: name.textContent!, cut: name.scrollWidth - name.clientWidth, width: at(name.getBoundingClientRect().width), nameEnd: at(name.getBoundingClientRect().right),
    top: at(row.getBoundingClientRect().top), pill: pill ? at(pill.left) : null, pillEnd: pill ? at(pill.right) : null, room: at(end.width),
    // From a time in sight to the end of the row.
    off: time.textContent ? at(end.right - time.getBoundingClientRect().right) : 0,
    timed: !!time.textContent && time.getClientRects().length > 0 && time.getBoundingClientRect().top < end.bottom - 2,
    commands: [...row.querySelectorAll(".row-actions, .row-add")].filter((c) => getComputedStyle(c).opacity === "1")
      .flatMap((c) => [...c.querySelectorAll("button")]).map((b) => b.getBoundingClientRect()).map((c) => [at(c.left), at(c.right)] as const),
  };
}));
type Row = Awaited<ReturnType<typeof rows>>[number];
/** What no pointer may move. */
const placed = ({ name, top, pill, pillEnd, room }: Row) => ({ name, top, pill, pillEnd, room });

/** `row` shows `n` commands, none over its name or its pill; a name with room for the «+» after it kept its width. */
function expectClear(rest: Row, row: Row, n: number, how: string): void {
  const at = `«${row.name}», ${how}`;
  expect(row.commands.length, `${at}: its commands`).toBe(n);
  expect(placed(row), `${at}: the row moved`).toEqual(placed(rest));
  for (const [left, right] of row.commands) {
    expect(left, `${at}: a command over the name`).toBeGreaterThanOrEqual(row.nameEnd - 0.1);
    expect(right <= row.pill! + 0.1 || left >= row.pillEnd! - 0.1, `${at}: a command over the pill (${left}-${right})`).toBe(true);
  }
  if (n === 1 || rest.pill! - rest.nameEnd >= 32) expect(row.width, `${at}: the name had room`).toBe(rest.width);
}

for (const width of [256, 288]) {
  test(`LAYOUT-46: in a folder a name takes the empty room before losing a letter, and the pointer moves nothing (${width})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript((sidebarWidth) => {
      localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth }));
    }, width);
    await goToApp(page);
    await expect(toggle(page, TIMED)).toBeVisible({ timeout: 20_000 });
    // With no chat a project has no arrow and counts as open: it has the «+» beside the circle.
    await shut(page, `project-chevron-${TIMED}`);
    await shut(page, `folder-chevron-${SHUT}`);
    // At rest nothing holds the pointer or the focus: the arrow just pressed would keep its row lit.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.mouse.move(900, 700);
    await expect.poll(async () => (await rows(page)).filter((r) => r.pill !== null).length, { timeout: 20_000 }).toBe(LADDER.length + 2);
    const rest = await rows(page);
    console.log(`name-room ${width} ${JSON.stringify(rest.map((r) => [r.name, r.cut, r.room, r.pill]))}`);
    const ladder = rest.filter((r) => LADDER.includes(r.name));

    // Cut only with nothing left to take: after the pill there is the room of the circle, whatever a short time does in it.
    expect(rest.filter((r) => r.cut > 0 && r.room > CIRCLE + 0.5).map((r) => [r.name, r.room]), "cut with room to take after the pill").toEqual([]);
    expect(rest.filter((r) => r.pill !== null && r.pill - r.nameEnd < 5.9).map((r) => r.name), "a name with no air before its pill").toEqual([]);
    expect(rest.filter((r) => r.timed && Math.abs(r.off) > 0.5).map((r) => [r.name, r.off]), "a time off the edge").toEqual([]);
    expect(rest.find((r) => r.name === FOLDER)!.timed, "an open folder says its time").toBe(true);
    // The case of the fault: whole, and only because the room gave way. A ladder this long crosses it at either width.
    const lent = ladder.filter((r) => r.cut <= 0 && r.room < COLUMN - 0.5);
    expect(lent.length, "names whole thanks to the room").toBeGreaterThan(0);
    // The others keep the column of the pills, on the pixel it was on.
    const column = ladder.filter((r) => r.room >= COLUMN - 0.05);
    expect(column.length).toBeGreaterThan(1);
    expect(new Set(column.map((r) => `${r.room} ${r.pillEnd}`)).size, "one column of pills").toBe(1);
    expect(column[0]!.room).toBe(COLUMN);
    // A folder has no command: its name takes all of the room.
    const folder = rest.find((r) => r.name === SHUT)!;
    expect(folder.cut).toBeGreaterThan(0);
    expect(folder.room).toBeLessThan(1);

    // A name with room, those that took it, one cut, and a shut project.
    const seen = async (name: string) => (await rows(page)).find((r) => r.name === name)!;
    for (const { name } of [column[0]!, ...lent, ladder.at(-1)!, rest.find((r) => r.name === TIMED)!]) {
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
