/**
 * board-settings-dropdown.spec.ts - the board settings are ONE dropdown on the
 * gear, and the cap inside it knows two brakes.
 *
 * WHAT IS MEASURED, and why it is geometry and not a screenshot:
 *
 *  - DROP-01  the gear, in the sheet of the bar, opens a panel ANCHORED to the
 *    gear: right edge on the gear's right edge, whole in the window, narrower
 *    than the board. A band under the toolbar would be as wide as the board and would
 *    push the columns down: the column's `y` is read before and after, and it
 *    must not move. The panel is portalled to <body>: none of it lives inside
 *    the board's subtree.
 *  - DROP-02  Escape closes it and the focus is back on the gear; a click
 *    outside closes it too. These are the `Menu` contract, and the point of
 *    using the primitive is that they come for free - so they are asserted,
 *    or "for free" is a hope.
 *  - DROP-03  a Select INSIDE the dropdown (the board language) opens, closes
 *    on Escape and on a pick, and the dropdown STAYS. Before the descendant
 *    rule in `useDismissable` the parent closed under the child's first click
 *    and the option could never be chosen.
 *  - DROP-04  "by resources": the two sliders with their coloured band and the
 *    band said in words, the live reading coloured against the threshold, the
 *    verdict line, and NO fixed-number box. A slider move writes the threshold
 *    once, in the wire name.
 *  - DROP-05  the choice survives a reload: the mode and the threshold come
 *    back from `GET /api/all-boards/settings`.
 *  - DROP-06  on a short window the panel caps itself inside the viewport and
 *    scrolls within: the last section is reachable and the page never grows.
 *
 * THE SETTINGS ROUTE IS STUBBED IN DROP-04 ONLY, to record what goes on the
 * wire when a slider moves: the subject there is the client's half of the
 * contract, one write per move, in the wire names. DROP-05 deliberately does
 * NOT stub it. Persistence is a property of the real row, and a scenario that
 * reloads against an in-memory answer proves only that the client re-reads
 * what the test itself invented.
 *
 * The system probes are stubbed the way `board-topbar-legibility.spec.ts` does
 * it: a load of 15.4 on 12 cores and 9.5 GB free of 32 is a machine over the
 * default load threshold and under the memory one, which is exactly the state
 * that tells the verdict line's two axes apart.
 *
 *  - DROP-12  the memory chart answers after the panel is open: read frame by
 *    frame from the first one drawn, the panel never leaves the window and
 *    neither of its edges moves.
 *  - DROP-11  an explanation is not only a tooltip: a tap on the button beside
 *    a field writes it under the row.
 *
 * @covers KANBAN-75, KANBAN-12, KANBAN-KICKOFF-RULES-01, KANBAN-FIELD-HELP-01
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { hermetic } from "./fixtures/hermetic";
import { removeTmpDir } from "./helpers/file-project";
import { openAdvanced, openCapMode } from "./helpers/open-cap-mode";
import { openThisBoard } from "./helpers/open-this-board";
import { openAddMenuItem } from "./helpers/add-menu";
import { openBoardSettings } from "./helpers/board-sheet";

hermetic(test);

const STAMP = Date.now();
const NAME = "capdrop";
const ROOT = `/tmp/e2e-${NAME}-${STAMP}`;
const DIR = `${ROOT}/${NAME}`;

const SHOTS = join(process.cwd(), "test-results", "settings-dropdown");
const topicIds: string[] = [];

/** The machine, stubbed: Topics over its own budget, on a busy machine. */
async function stubMachine(page: Page) {
  await page.route((url) => url.pathname === "/api/system/dispatch-capacity", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        recommended: 2, cores: 12, totalMemGB: 32, availableMemGB: 9.5, load1: 15.4, running: 1,
        oursCores: 1.2, budgetCores: 6,
        // 7.4 core-units of ours against the 6.0 at our disposal (60% of the
        // 10 cores the others leave): over it, which is what makes the colour
        // assertable. The verdict is the gate's, so the stub says it too.
        budgetShare: 0.6, budgetCoreUnits: 7.2, usableCoreUnits: 6,
        usedCoreUnits: 7.4, usedMemGB: 8, otherCoreUnits: 2, frozen: 0,
        // The whole Mac: 88% CPU, 70% memory (1 - 9.5/32). The one number is 88, red.
        machineCpuPct: 88, machineMemPct: 70,
        admission: { admit: false, blockedBy: "cpu", firstAgentExempt: false, costCoreUnits: 1 },
        reason: "12 core, base 4",
      }),
    }));
}

/**
 * A server that KNOWS the three fields, layered over the real one: PATCHes
 * carrying them are recorded and answered, everything else passes through.
 * Returns the recorded writes so the test can say what went on the wire.
 */
async function stubBrakeServer(page: Page) {
  const extras: Record<string, unknown> = {};
  const writes: Array<Record<string, unknown>> = [];
  // The last answer the real server gave: a PATCH that carries ONLY the three
  // fields has nothing the real server understands, so it is answered from
  // here instead of being turned into a GET (Playwright disposes the response
  // of a request whose method was rewritten, measured: "Response has been
  // disposed" on every such PATCH). The client always reads before it writes,
  // so the copy is there by the time a write comes.
  let last: Record<string, unknown> | null = null;
  await page.route((url) => url.pathname === "/api/all-boards/settings", async (route) => {
    const req = route.request();
    if (req.method() === "PATCH") {
      const body = JSON.parse(req.postData() ?? "{}") as Record<string, unknown>;
      writes.push(body);
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(body)) {
        if (k === "maxAgentsMode" || k === "budgetShare") extras[k] = v;
        else rest[k] = v;
      }
      if (Object.keys(rest).length > 0 || !last) {
        const res = await route.fetch(Object.keys(rest).length > 0 ? { postData: JSON.stringify(rest) } : {});
        last = (await res.json()) as Record<string, unknown>;
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...last, ...extras }) });
    }
    const res = await route.fetch();
    last = (await res.json()) as Record<string, unknown>;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...last, ...extras }) });
  });
  return writes;
}

/**
 * The project window may ALREADY hold a Board pane: the previous test's page
 * flushes its pane store on close, and that write can land after this test's
 * reset (measured on a bundle built from HEAD, so it predates this spec: the
 * `+` menu then has no "Board" entry and the helper gives up). A Board tab that
 * is already there is opened by clicking it, which is what a person would do.
 */
async function boardAlreadyThere(page: Page): Promise<boolean> {
  if (await page.getByTestId("kanban-board").isVisible().catch(() => false)) return true;
  const tab = page.getByTestId("project-window").locator('[data-testid="pane-tab-label"]', { hasText: /^Board$/ });
  if ((await tab.count()) === 0) return false;
  await tab.first().click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15000 });
  return true;
}

async function openBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0 && (await projectsSection.getAttribute("aria-expanded")) === "false") {
    await projectsSection.click();
  }
  const row = projectRow(page, NAME);
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 15000 });
  if (await boardAlreadyThere(page)) return;
  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15000 });
}

// By role: the tooltip takes the `title` away while the pointer is on the button.
const gear = (page: Page) => page.getByRole("button", { name: "Impostazioni avvio automatico" });

/** Writes the checks floor and waits for the PATCH that carries it to answer.
 *  The field commits on blur and does not await the call, so without this a
 *  reload can cancel the write and the round-trip assertion after it would be
 *  testing a race the app does not have. */
async function writeFloor(page: Page, gb: string) {
  await openFloor(page);
  const box = page.getByTestId("checks-floor-gb");
  const written = page.waitForResponse(
    (r) => r.url().includes("/api/all-boards/settings") && r.request().method() === "PATCH" && r.ok(),
    { timeout: 15000 },
  );
  await box.fill(gb);
  await box.blur();
  await written;
  await expect(box).toBeEnabled();
}
/** The checks floor speaks in GB, so it sits folded (24/09): open it first. */
async function openFloor(page: Page) {
  // With the dashboard the fold lives inside Advanced (closed by default): open that first.
  const advanced = page.getByTestId("settings-advanced");
  if ((await advanced.count()) > 0 && (await advanced.getAttribute("open")) === null) await advanced.locator("summary").first().click();
  const fold = page.getByTestId("checks-floor-control");
  if ((await fold.getAttribute("open")) === null) await fold.locator("summary").click();
}
const menu = (page: Page) => page.getByTestId("board-settings-menu");
const panel = (page: Page) => page.getByTestId("board-settings-panel");

test.describe("Impostazioni della board: un dropdown sul ⚙, due freni dentro", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(SHOTS, { recursive: true });
    mkdirSync(DIR, { recursive: true });
    writeFileSync(`${DIR}/package.json`, JSON.stringify({ name: NAME }, null, 2));
    const topic = await createTopic(request, `${NAME}-${STAMP}`, { projectPath: DIR });
    topicIds.push(topic.id);
  });

  test.afterAll(async ({ request }) => {
    for (const id of topicIds) await deleteTopic(request, id).catch(() => {});
    removeTmpDir(ROOT);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, DIR);
    await seedProjectPane(page.request, DIR);
    await stubMachine(page);
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test("DROP-01: il ⚙ apre un pannello ancorato al ⚙, e le colonne non si muovono", async ({ page }) => {
    await page.goto("/");
    await openBoard(page);
    const board = page.getByTestId("kanban-board");
    const column = page.getByTestId("kanban-column-todo");
    const columnBefore = (await column.boundingBox())!;

    await expect(menu(page)).toHaveCount(0);
    await openBoardSettings(page);
    await expect(menu(page)).toBeVisible();
    await expect(panel(page)).toBeVisible();

    // Anchored: right edge on the gear's right edge (within the clamp margin).
    // The gear is a row of the bar's sheet, halfway down the window: the panel
    // takes the side with more room, so its top is not asked, only that it is
    // whole in the window. Narrow: a dropdown, not a band.
    // The panel's body arrives after it opens and it is placed again as it grows: read once it stands.
    await expect(async () => {
      const g = (await gear(page).boundingBox())!;
      const m = (await menu(page).boundingBox())!;
      const b = (await board.boundingBox())!;
      expect(Math.abs(m.x + m.width - (g.x + g.width)), "il bordo destro del pannello non sta sul ⚙").toBeLessThanOrEqual(12);
      expect(m.y, "il pannello esce dall'alto").toBeGreaterThanOrEqual(0);
      expect(m.y + m.height, "il pannello esce dal fondo della finestra").toBeLessThanOrEqual(800);
      // A band was as wide as the board; a dropdown has a reading width of its
      // own (the shell caps it at 650px plus the surface's hairline).
      expect(m.width, "largo come una banda, non come un dropdown").toBeLessThanOrEqual(654);
      expect(b.width - m.width, "il pannello copre la barra da parte a parte").toBeGreaterThan(100);
      expect(m.height, "un dropdown senza tetto: piu' alto del viewport").toBeLessThanOrEqual(800 * 0.7 + 16);
    }).toPass({ timeout: 5_000 });

    // Floating: the columns did not move, and the panel is not in the board's subtree.
    const columnAfter = (await column.boundingBox())!;
    expect(columnAfter.y).toBe(columnBefore.y);
    await expect(board.getByTestId("board-settings-panel")).toHaveCount(0);

    await page.screenshot({ path: join(SHOTS, "dropdown-aperto.png"), clip: { x: 0, y: 0, width: 1280, height: 700 } });

    // Scrollable body: the last section is reachable by scrolling the panel.
    await openThisBoard(page);
    await panel(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(panel(page).getByText("Alla consegna", { exact: true })).toBeInViewport();
  });

  test("DROP-06: su una finestra bassa il pannello sta nel viewport e scorre dentro di se'", async ({ page }) => {
    // 1000x560: a laptop with the dock and a browser chrome. The band used to
    // grow the page; the dropdown must cap itself and scroll INSIDE, so the
    // last section is reachable without the page moving.
    await page.setViewportSize({ width: 1000, height: 560 });
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await expect(panel(page)).toBeVisible();
    const m = (await menu(page).boundingBox())!;
    expect(m.y + m.height, "il pannello esce dal fondo della finestra").toBeLessThanOrEqual(560);
    expect(m.y, "il pannello esce dall'alto").toBeGreaterThanOrEqual(0);
    await openThisBoard(page);
    const last = panel(page).getByText("Alla consegna", { exact: true });
    await expect(last).not.toBeInViewport();
    // The delivery section is now taller than this window, so its title and its
    // last control are reached one after the other, never both at once.
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    await panel(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(page.getByTestId("board-deploy-command")).toBeInViewport();
  });

  test("DROP-02: Escape chiude e il fuoco torna al ⚙; un click fuori chiude", async ({ page }) => {
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(gear(page)).toBeFocused();

    await gear(page).click();
    await expect(menu(page)).toBeVisible();
    // A point of the first column the panel leaves free: it hangs from a row of the sheet, so where it covers moves.
    const free = await page.evaluate(() => {
      const column = document.querySelector('[data-testid="kanban-column-backlog"]')!;
      const box = column.getBoundingClientRect();
      for (let y = box.top + 10; y < box.bottom - 10; y += 20) {
        for (let x = box.left + 10; x < box.right - 10; x += 20) if (column.contains(document.elementFromPoint(x, y))) return { x, y };
      }
      return null;
    });
    expect(free, "a point of the first column outside the panel").not.toBeNull();
    await page.mouse.click(free!.x, free!.y);
    await expect(menu(page)).toHaveCount(0);
  });

  test("DROP-12: from its first frame the panel is whole in the window and neither edge moves, though the memory chart comes later", async ({ page }) => {
    // The chart's series is answered only once the panel has been on screen for a while, as on a busy machine.
    let arrive = () => {};
    const arrived = new Promise<void>((done) => { arrive = done; });
    await page.route((url) => url.pathname === "/api/dispatch/memory-queue", async (route) => {
      await arrived;
      const history = Array.from({ length: 30 }, (_, i) => ({ at: new Date(Date.now() - (29 - i) * 60_000).toISOString(), freeGB: 9 - i / 20, running: i > 15 ? 1 : 0 }));
      await route.fulfill({ json: { reading: { freeGB: 9.5, at: null }, threshold: { startGB: 3.5 }, queue: [], running: [], consumers: [], history } });
    });
    await page.addInitScript(() => {
      const frames: { top: number; bottom: number }[] = [];
      (window as unknown as { panelFrames: typeof frames }).panelFrames = frames;
      const read = () => {
        const el = document.querySelector('[data-testid="board-settings-menu"]');
        if (el?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) { const r = el.getBoundingClientRect(); frames.push({ top: r.top, bottom: r.bottom }); }
        requestAnimationFrame(read);
      };
      requestAnimationFrame(read);
    });
    const frames = () => page.evaluate(() => (window as unknown as { panelFrames: { top: number; bottom: number }[] }).panelFrames);
    const atLeast = async (n: number) => expect.poll(async () => (await frames()).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(n);

    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await expect(page.getByTestId("dispatch-chart-empty")).toBeVisible();
    await atLeast(10);
    arrive();
    await expect(page.getByTestId("dispatch-chart")).toBeVisible();
    await atLeast((await frames()).length + 20);

    const seen = await frames();
    const spread = (edge: "top" | "bottom") => Math.max(...seen.map((f) => f[edge])) - Math.min(...seen.map((f) => f[edge]));
    expect(Math.min(...seen.map((f) => f.top)), "out of the top of the window").toBeGreaterThanOrEqual(0);
    expect(Math.max(...seen.map((f) => f.bottom)), "out of the bottom of the window").toBeLessThanOrEqual(800);
    expect(spread("top"), "the top edge jumps").toBeLessThanOrEqual(4);
    expect(spread("bottom"), "the bottom edge jumps").toBeLessThanOrEqual(4);
  });

  test("DROP-03: una tendina dentro il dropdown si apre e si chiude senza portarselo via", async ({ page }) => {
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await openThisBoard(page);
    const language = page.getByTestId("board-language");
    await expect(language).toBeVisible();

    // Escape on the child closes the CHILD only.
    await language.click();
    const options = page.getByRole("option");
    await expect(options.first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(options).toHaveCount(0);
    await expect(panel(page)).toBeVisible();

    // Picking the already-selected option: the child closes, the parent stays,
    // and nothing is written (same value).
    await language.click();
    await expect(options.first()).toBeVisible();
    await page.getByRole("option", { selected: true }).click();
    await expect(options).toHaveCount(0);
    await expect(panel(page)).toBeVisible();
    await expect(language).toBeVisible();
  });

  test("DROP-04: a budget: una manopola in % del libero, una riga viva col verdetto, e niente numero fisso", async ({ page }) => {
    const writes = await stubBrakeServer(page);
    await stubMachine(page);
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);

    const control = page.getByTestId("global-cap-control");
    await expect(control).toBeVisible();
    await openAdvanced(page);
    // Born "by count", with the number box.
    await expect(page.getByTestId("global-cap-brake-count")).toHaveAttribute("aria-checked", "true");
    await openCapMode(page);
    await expect(page.getByTestId("global-cap-mode-auto")).toBeVisible();

    await page.getByTestId("global-cap-brake-resources").click();
    await expect(page.getByTestId("global-cap-brake-resources")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => writes.some((w) => w.maxAgentsMode === "resources")).toBe(true);

    // The fixed number does not apply, so it is not there to be believed.
    await expect(page.getByTestId("global-cap-max")).toHaveCount(0);
    await expect(page.getByTestId("global-cap-mode-fixed")).toHaveCount(0);

    // ONE knob, a share of what is free.
    const budget = page.getByTestId("global-cap-budget-slider");
    await expect(page.getByTestId("global-cap-budget-value")).toHaveText("fino al 60% del Mac libero");

    // The live reading, as shares of the Mac: 7.4 of 12 is 62%, the ceiling
    // 6.0 of 12 is 50%. Over it, so red.
    const live = page.getByTestId("global-cap-budget-live");
    await expect(live).toHaveAttribute("data-band", "red");
    await expect(live).toHaveText("Topics usa il 62% del Mac, può arrivare al 50%");

    // The verdict is no longer repeated at the bottom of the panel: the one answer
    // sits on top (and speaks only when a card waits). The busy line is a wait,
    // so amber, never red.
    await expect(page.getByTestId("global-cap-verdict")).toHaveCount(0);

    // No technical word in the text a person reads without opening anything.
    const visible = await control.evaluate((node) => {
      const clone = node.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("details, [data-technical]").forEach((d) => d.remove());
      return clone.textContent ?? "";
    });
    expect(visible).not.toMatch(/\b(core|core-unit\w*|CPU|RAM|GB|load)\b/i);
    if (process.env.LOAD_PCT_SHOTS) await control.screenshot({ path: join(process.env.LOAD_PCT_SHOTS, "settings.png") });

    // What the share buys on both axes is folded away, and opens on request.
    const units = page.getByTestId("global-cap-budget-units");
    await expect(units).toBeHidden();
    await page.getByTestId("global-cap-details").first().locator("summary").click();
    await expect(units).toBeVisible();
    await expect(units).toContainText("12 core");
    await expect(units).toContainText("7.2 core-unità");
    await page.screenshot({ path: join(SHOTS, "a-budget.png"), clip: { x: 0, y: 0, width: 1280, height: 700 } });

    // Moving the knob: the two units follow under the finger, ONE write per
    // move goes out in the wire name, and at 80% the machine is back inside.
    await budget.fill("0.8");
    await expect(page.getByTestId("global-cap-budget-value")).toHaveText("fino all'80% del Mac libero");
    await expect(units).toContainText("9.6 core-unità");
    await expect.poll(() => writes.filter((w) => "budgetShare" in w).map((w) => w.budgetShare)).toEqual([0.8]);

    await budget.fill("0.15");
    await expect(page.getByTestId("global-cap-budget-value")).toHaveText("fino al 15% del Mac libero");
    await expect.poll(() => writes.filter((w) => "budgetShare" in w).map((w) => w.budgetShare)).toEqual([0.8, 0.15]);
  });

  test("DROP-05: la modalita' e il budget scelti tornano dopo il ricarico", async ({ page }) => {
    // NO STUB HERE, and that is the whole point of this scenario: persistence
    // is what the real row does. Answered from memory, a reload would only
    // prove that the client re-reads what the test itself just made up. The
    // server side of KANBAN-75 lands with this one, so the '*' row understands
    // the three fields and the reload goes all the way to SQLite and back.
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await openAdvanced(page);
    await page.getByTestId("global-cap-brake-resources").click();
    const budget = page.getByTestId("global-cap-budget-slider");
    await expect(budget).toBeVisible();
    await budget.fill("0.85");
    await expect(page.getByTestId("global-cap-budget-value")).toHaveText("fino all'85% del Mac libero");

    await page.reload();
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15000 });
    await openBoardSettings(page);
    await openAdvanced(page);
    await expect(page.getByTestId("global-cap-brake-resources")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("global-cap-budget-value")).toHaveText("fino all'85% del Mac libero");
    await expect(page.getByTestId("global-cap-max")).toHaveCount(0);

    // Back to "by count": the three states and the number are back.
    await page.getByTestId("global-cap-brake-count").click();
    await openCapMode(page);
    await expect(page.getByTestId("global-cap-mode-auto")).toBeVisible();
    await expect(page.getByTestId("global-cap-budget-slider")).toHaveCount(0);
  });

  test("DROP-07: il pavimento memoria dei check si scrive, torna dopo il ricarico, e a 0 dice che il freno e' spento", async ({ page }) => {
    // NO STUB, same reason as DROP-05: what is being claimed is that the number
    // reaches the '*' row and comes back, not that the client re-reads its own
    // optimistic value. This one matters more than most settings because it
    // decides whether a delivery's check commands wait before they are spawned:
    // a field that looked saved and was not would be a wait nobody can explain.
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await openFloor(page);
    const floor = page.getByTestId("checks-floor-gb");
    await expect(floor).toBeVisible();
    // The default a fresh row is born with, and the change this round landed.
    await expect(floor).toHaveValue("3");
    // WAIT FOR THE WRITE, not for the box. The commit is fire-and-forget, so a
    // reload fired right after the blur can cancel the PATCH in flight and the
    // test would then be measuring its own race instead of the round trip.
    await writeFloor(page, "5");

    // `openBoard` AND NOT a bare wait for the board: a reload restores whatever
    // layout the window had, which after the tests before this one is a project
    // window with the file pane beside the board — the toolbar ends up clipped
    // at the right edge and the gear never becomes clickable. `openBoard` is
    // idempotent (it returns at once if the board pane is already there), so it
    // re-establishes the pane this test is about instead of trusting the restore.
    await page.reload();
    await openBoard(page);
    await openBoardSettings(page);
    await openFloor(page);
    await expect(page.getByTestId("checks-floor-gb")).toHaveValue("5");

    // Zero is a setting, not an empty box: it survives the round trip AND the
    // hint changes to say the brake is off, which is the only place that fact
    // is written for whoever is looking at the panel.
    await writeFloor(page, "0");
    await expect(page.getByTestId("checks-floor-hint")).toContainText("Freno spento");
    await page.reload();
    await openBoard(page);
    await openBoardSettings(page);
    await openFloor(page);
    await expect(page.getByTestId("checks-floor-gb")).toHaveValue("0");
    await expect(page.getByTestId("checks-floor-hint")).toContainText("Freno spento");

    // Put it back, so the isolated test server does not carry a switched-off
    // brake into whatever runs next in the same file.
    await writeFloor(page, "3");
  });

  test("DROP-08: with the worktree off, why fan-out and auto-merge are greyed out is a visible line, not a hover title", async ({ page }) => {
    // A finger never sees a `title`: on a phone the two controls were simply
    // dead. The reason is written under the worktree switch now.
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await expect(panel(page)).toBeVisible();
    await openThisBoard(page);
    const worktree = panel(page).getByRole("checkbox", { name: /Isola ogni agent in un git worktree/ });
    const line = panel(page).getByTestId("board-settings-needs-worktree");
    // The box is controlled: it flips when the PATCH answers, so it is
    // clicked and then waited on, not `check()`ed (which wants it at once).
    const flip = async (on: boolean) => {
      if ((await worktree.isChecked()) === on) return;
      await worktree.click();
      await expect(worktree).toBeChecked({ checked: on, timeout: 10_000 });
    };
    const wasOn = await worktree.isChecked();
    try {
      await flip(true);
      await expect(line).toHaveCount(0);
      await flip(false);
      await expect(line).toBeVisible();
      await expect(line).toContainText("richiedono il worktree");
      await flip(true);
      await expect(line).toHaveCount(0);
    } finally {
      await flip(wasOn);
    }
  });

  test("DROP-09: the board's own workflow rules, CI phase switch and paths a person must look at, are written and come back after a reload", async ({ page }) => {
    // The generic paths live in the code; the panel holds only THIS board's.
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await expect(panel(page)).toBeVisible();
    await openThisBoard(page);
    const paths = panel(page).getByTestId("board-workflow-paths");
    await paths.scrollIntoViewIfNeeded();
    await expect(panel(page).getByText("Fase CI")).toBeVisible();
    await expect(panel(page).getByText("Da far guardare a te")).toBeVisible();
    await panel(page).getByTestId("board-workflow-ci-off").click();
    await paths.fill("client/src/** # interface\nscripts/** # the judge");
    await paths.blur();
    await expect(paths).toHaveValue(/client\/src\/\*\* # interface/, { timeout: 10_000 });
    await page.reload();
    await openBoard(page);
    await openBoardSettings(page);
    await openThisBoard(page);
    const again = panel(page).getByTestId("board-workflow-paths");
    await again.scrollIntoViewIfNeeded();
    await expect(again).toHaveValue("client/src/** # interface\nscripts/** # the judge");
    await expect(panel(page).getByTestId("board-workflow-ci-off")).toHaveClass(/bg-emerald/);
    await panel(page).getByTestId("board-workflow-ci-after").click();
    await expect(panel(page).getByTestId("board-workflow-ci-after")).toHaveClass(/bg-emerald/);
    await again.scrollIntoViewIfNeeded();
    await panel(page).getByTestId("board-workflow-rules").screenshot({ path: join(SHOTS, "workflow-regole.png") });
    await page.screenshot({ path: join(SHOTS, "workflow-pannello.png") });
  });

  test("DROP-10: the rules for the agents are written from the panel and come back after a reload", async ({ page }) => {
    // NO STUB: the claim is that the text reaches this board's row and returns.
    await page.goto("/");
    await openBoard(page);
    await openBoardSettings(page);
    await openThisBoard(page);
    const rules = panel(page).getByTestId("board-kickoff-rules");
    await rules.scrollIntoViewIfNeeded();
    // The field commits on blur without awaiting: wait for the write before reloading.
    const written = page.waitForResponse(
      (r) => /\/boards\/[^/]+\/settings/.test(r.url()) && r.request().method() === "PATCH" && r.ok(),
      { timeout: 15000 },
    );
    await rules.fill("Run the unit tests before delivering.\nKeep the public API unchanged.");
    await rules.blur();
    await written;
    await page.reload();
    await openBoard(page);
    await openBoardSettings(page);
    await openThisBoard(page);
    const again = panel(page).getByTestId("board-kickoff-rules");
    await again.scrollIntoViewIfNeeded();
    await expect(again).toHaveValue("Run the unit tests before delivering.\nKeep the public API unchanged.");
    // The real panel at the three widths the reviewer looks at.
    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      // The panel changes shape with the width and may close on the way: retried until the field holds.
      await expect(async () => {
        if (!(await again.isVisible())) {
          await openBoardSettings(page);
          await openThisBoard(page);
        }
        await again.scrollIntoViewIfNeeded({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
      await page.screenshot({ path: join(SHOTS, `kickoff-rules-${width}.png`) });
    }
    // Put the board back as it was born.
    await again.fill("");
    await again.blur();
  });

  test.describe("under a finger", () => {
    test.use({ hasTouch: true });

    test("DROP-11: every explanation opens with a tap, and the tap does not flip the setting", async ({ page }) => {
      await page.goto("/");
      await openBoard(page);
      await openBoardSettings(page);
      await openThisBoard(page);
      const paused = panel(page).getByTestId("board-dispatch-paused");
      const before = await paused.isChecked();
      const help = panel(page).getByRole("button", { name: "Spiega «Metti in pausa questa board»" });
      const note = panel(page).getByTestId("field-help-note");
      await expect(note).toHaveCount(0);
      await help.scrollIntoViewIfNeeded();
      await help.tap();
      await expect(note).toContainText("Ferma il dispatch di QUESTA board");
      await expect(help).toHaveAttribute("aria-expanded", "true");
      expect(await paused.isChecked()).toBe(before);
      const box = (await help.boundingBox())!;
      expect(Math.min(box.width, box.height), "a finger target under 44px").toBeGreaterThanOrEqual(44);
      await help.tap();
      await expect(note).toHaveCount(0);
    });
  });
});
