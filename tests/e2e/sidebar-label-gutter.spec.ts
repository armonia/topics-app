/**
 * THE AIR LEFT OF A SIDEBAR LABEL, measured in the live DOM.
 *
 * Reported on the board (card 14c086a5): "a lot of space in the sidebar tabs,
 * left of the labels, for nothing". The defect is a few pixels wide, so an
 * image cannot decide it: what decides it is the distance between the left
 * edge of the SIDEBAR and the first ink of the label.
 *
 * WHY A RANGE RECT AND NOT THE ELEMENT'S. The name element is a flex child
 * that stretches over the free width, and on some rows it carries padding of
 * its own: its `getBoundingClientRect().left` measures the BOX, not the first
 * letter. A `Range` over the text node measures where the ink actually starts,
 * which is the thing the report is about.
 *
 * WHAT LABELGUTTER-01 DOES *NOT* MEASURE. The indent per depth is a WANTED
 * difference (it is how the hierarchy is read), so the budget above only
 * judges the rows at depth 0: the CONSTANT gutter every row pays. The indent
 * itself is LABELGUTTER-02, which seeds the second depth it needs instead of
 * hoping the world has one.
 *
 * @covers LAYOUT-30
 */
import { test, expect } from "@playwright/test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { goToApp } from "./helpers";
import {
  createTopic,
  deleteTopic,
  resetProjectPanes,
  openBaselineChats,
  seedProjectInnerChats,
  seedProjectPane,
} from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { SIDEBAR_LABEL_GUTTER_MAX } from "../../client/src/lib/selectionStyles";
import { removeTmpDir } from "./helpers/file-project";

hermetic(test);

/** One sidebar label, as the browser laid it out. */
interface LabelMetrics {
  /** `chat`, `project`, `board`, ... only to make a red readable. */
  kind: string;
  /** The text itself, truncated. */
  text: string;
  /** Distance from the sidebar's left edge to the first ink of the label. */
  gutter: number;
  /** Distance from the sidebar's left edge to the row's own left edge. */
  rowInset: number;
}

async function readLabels(page: import("@playwright/test").Page): Promise<LabelMetrics[]> {
  return page.evaluate(() => {
    const tree = document.querySelector('[role="tree"]');
    const scope = tree?.parentElement ?? tree;
    if (!scope) return [];
    const sidebarLeft = scope.getBoundingClientRect().left;
    // A door of the first line is centred in its half of the column: it has no gutter to keep.
    return Array.from(scope.querySelectorAll("[data-row-name]"))
      .filter((el) => !el.closest(".nav-tile"))
      .map((el) => {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) return null;
        // The first ink, not the box: a Range over the text node.
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node: Node | null = walker.nextNode();
        while (node && !(node.textContent ?? "").trim()) node = walker.nextNode();
        if (!node) return null;
        const range = document.createRange();
        range.selectNodeContents(node);
        const ink = range.getBoundingClientRect();
        if (ink.width === 0) return null;
        // The row card: what carries the depth indent on its left margin.
        const row = el.closest('[role="treeitem"]') ?? el.closest("button") ?? el.parentElement;
        const rowBox = (row ?? el).getBoundingClientRect();
        return {
          kind: el.getAttribute("data-row-name") ?? "?",
          text: (el.textContent ?? "").trim().slice(0, 24),
          gutter: Math.round((ink.left - sidebarLeft) * 10) / 10,
          rowInset: Math.round((rowBox.left - sidebarLeft) * 10) / 10,
        };
      })
      .filter((n): n is NonNullable<typeof n> => n !== null);
  });
}

/**
 * THE SECOND DEPTH IS SEEDED, NOT HOPED FOR.
 *
 * The hermetic baseline is FLAT: a board row and a chat row, both at inset 0.
 * The first version of LABELGUTTER-02 noticed that and stepped aside
 * (`insets.length < 2` and skip), so it never ran once while the report
 * counted it as a test. A test that cannot fail is worse than a missing one.
 *
 * A nested row exists only where the sidebar has a PARENT: a project row with
 * its chats inside (the accordion, `renderChatItem(child, 2)`), which is also
 * the everyday shape of this app. `parentId` on a topic gives no indent, and a
 * raw `POST /api/topics` never even reaches the sidebar: since the tab-driven
 * redesign a row shows only while a pane of it is open. Hence the three seeds
 * below, all through the same helpers the rest of the suite uses: the project
 * pane (which is also what auto-expands the accordion), the chat that belongs
 * to that project, and the chat as an open pane INSIDE the project window.
 */
// The REAL path: the server canonicalises a topic's projectPath (`/var` is
// `/private/var` on macOS), while the pane seeds key on the string they get.
// With the raw tmpdir the sidebar showed TWO project rows of the same name and
// the nested chat under neither (retried on every run since 2026-09-03 17:25).
const NESTED_PROJECT = join(realpathSync(tmpdir()), `e2e-label-gutter-${Date.now()}`);
const NESTED_PROJECT_NAME = NESTED_PROJECT.split("/").pop() ?? "";
// Short on purpose: `readLabels` truncates the text it reports at 24 chars, and
// the assertion below finds this row by an EXACT match on that text.
const NESTED_CHAT_NAME = `Gutter child ${Date.now() % 1000000}`;

test.describe("sidebar: the air left of a label", () => {
  let nestedChatId = "";

  test.beforeAll(async ({ request }) => {
    mkdirSync(NESTED_PROJECT, { recursive: true });
    writeFileSync(join(NESTED_PROJECT, "package.json"), JSON.stringify({ name: NESTED_PROJECT_NAME }));
    nestedChatId = (await createTopic(request, NESTED_CHAT_NAME, { projectPath: NESTED_PROJECT })).id;
  });

  test.afterAll(async ({ request }) => {
    if (nestedChatId) await deleteTopic(request, nestedChatId).catch(() => {});
    removeTmpDir(NESTED_PROJECT);
  });

  // Both cases get the SAME world, retries included: the top-level budget is
  // then measured on a sidebar that actually has a project row in it, which is
  // the harder case, and not on a two-row world that flatters it.
  test.beforeEach(async ({ request }) => {
    await resetProjectPanes(request, NESTED_PROJECT).catch(() => {});
    await seedProjectPane(request, NESTED_PROJECT);
    await seedProjectInnerChats(request, NESTED_PROJECT, [nestedChatId]);
    // The top-level chats LABELGUTTER-02 compares the nested one against.
    await openBaselineChats(request);
  });

  test("LABELGUTTER-01: a top-level label starts inside the budget", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-30" });
    await goToApp(page);
    await expect(page.locator('[role="tree"]').first()).toBeVisible({ timeout: 15000 });

    const labels = await readLabels(page);
    expect(labels.length, "no sidebar label was measurable").toBeGreaterThan(0);

    // Top level = the shallowest row inset. Deeper rows pay the indent step on
    // purpose and are judged by the second assertion, not by this budget.
    const top = Math.min(...labels.map((l) => l.rowInset));
    const topLevel = labels.filter((l) => Math.abs(l.rowInset - top) < 1);
    const worst = Math.max(...topLevel.map((l) => l.gutter));

    // eslint-disable-next-line no-console -- the measurement IS the point of this spec: a number in the log is what makes a regression readable instead of just red.
    console.log(
      `[label-gutter] ${topLevel.map((l) => `${l.kind}:${l.text}=${l.gutter}`).join(" | ")}`,
    );

    expect(
      worst,
      `a top-level sidebar label starts ${worst}px from the sidebar edge, budget ` +
        `${SIDEBAR_LABEL_GUTTER_MAX}. Before card 14c086a5 it was 60px: row inset 6 + row ` +
        `padding 8 + accordion slot 12 + gap 8 + glyph slot 18 + gap 8, and on a chat the ` +
        `two slots are empty boxes. Labels: ` +
        topLevel.map((l) => `${l.kind}:${l.text}=${l.gutter}`).join(" | "),
    ).toBeLessThanOrEqual(SIDEBAR_LABEL_GUTTER_MAX);
  });

  test("LABELGUTTER-02: the depth indent is still readable", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-30" });
    await goToApp(page);
    await expect(page.locator('[role="tree"]').first()).toBeVisible({ timeout: 15000 });

    // The seed reached the DOM, or the measurement below means nothing. These
    // two are the ONLY guards in this test and they are assertions, not exits:
    // a world that failed to seed makes the case RED, it does not make it
    // vanish from the report.
    await expect(
      page.locator('[data-row-name="project"]').filter({ hasText: NESTED_PROJECT_NAME }).first(),
      `the seeded project row "${NESTED_PROJECT_NAME}" is not in the sidebar: without a parent row ` +
        `there is no second depth to measure`,
    ).toBeVisible({ timeout: 15000 });
    await expect(
      page.locator('[data-row-name="chat"]').filter({ hasText: NESTED_CHAT_NAME }).first(),
      `the seeded chat "${NESTED_CHAT_NAME}" is not nested under its project row`,
    ).toBeVisible({ timeout: 15000 });

    const labels = await readLabels(page);
    expect(labels.length, "no sidebar label was measurable").toBeGreaterThan(0);
    const situation = "rows: " + labels.map((l) => `${l.kind}:${l.text}@${l.rowInset}`).join(" | ");

    // eslint-disable-next-line no-console -- same reason as LABELGUTTER-01: the number in the log is what makes a regression readable instead of just red.
    console.log(`[label-gutter] ${situation}`);

    // TWO CHAT ROWS, not a chat against a project row. Comparing different row
    // kinds would put their own chrome into the difference (a project row
    // carries a chevron and a favicon, and it sits inside the group card), and
    // that chrome would keep the numbers apart even with the indent at zero.
    // Two rows of the SAME component leave only one variable in the
    // subtraction: the depth.
    const chats = labels.filter((l) => l.kind === "chat");
    const nested = chats.find((l) => l.text === NESTED_CHAT_NAME);
    expect(
      nested,
      `the seeded chat "${NESTED_CHAT_NAME}" is not among the measurable rows. ` + situation,
    ).toBeTruthy();
    const flat = chats.filter((l) => l.text !== NESTED_CHAT_NAME);
    expect(
      flat.length,
      `no top-level chat row to compare the nested one against. ` + situation,
    ).toBeGreaterThan(0);

    const step = (nested?.rowInset ?? NaN) - Math.min(...flat.map((l) => l.rowInset));
    const nameStep = (nested?.gutter ?? NaN) - Math.min(...flat.map((l) => l.gutter));

    // Card 76c69af7: the first level of an open project is read from its CARD,
    // not from an indent: its chats start on the project name's column, with no
    // empty gutter. On the desktop its box sits 4px inside that card, and the
    // name does not move. Deeper levels still pay SIDEBAR_INDENT_STEP each.
    expect(
      Math.abs(nameStep - 16),
      `the name of the chat in the project's card is stepped ${nameStep}px from a top-level chat's, not the 16 of its project's arrow. ` + situation,
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(step - 4),
      `the box of the chat in the project's card is ${step}px in, not 4. ` + situation,
    ).toBeLessThanOrEqual(1);
    await expect(
      page.locator('[data-project-island] [data-row-name="chat"]').filter({ hasText: NESTED_CHAT_NAME }),
      `the nested chat is not inside its project's card, so nothing says it is a child. ` + situation,
    ).toBeVisible();
  });
});
