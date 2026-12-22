/**
 * ONE ACCORDION COLUMN IN THE SIDEBAR, measured in the live DOM.
 *
 * Reported on the board (card 150ebafb): a row without an accordion started
 * further left than a row that has one, so the same column carried two
 * alignments. The cause was a MISSING BOX, not a wrong number: the chevron was
 * rendered inside a condition with no else branch, so a row with nothing to
 * expand reserved nothing and its content began `ROW_CHEVRON_SLOT` (12px) plus
 * `ROW_GAP` (8px) left of its sister's.
 *
 * Since card 7a60e80e the project chevron sits right of its name, so no row
 * reserves an EMPTY accordion box any more: with it a chat, a terminal or a
 * browser started 16px right of the project names and read as their child.
 *
 * The verification is NOT by eye. Every row of the tree is read with
 * `getBoundingClientRect()`, and two things are demanded of the real layout:
 *
 *   1. no row opens with an empty accordion box;
 *   2. inside one depth level (rows share the same left edge) the first thing
 *      a row draws starts at ONE left value, not two.
 *
 * The companion unit test, `client/src/components/Sidebar/rowChevronColumn.test.ts`,
 * covers the row families no fixture happens to render here.
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { openBaselineChats } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/** What one sidebar row is worth, read from the layout the browser computed. */
interface RowMetrics {
  /** Accessible name, only to make a red readable. */
  name: string;
  /** Left edge of the row card: rows of the same depth share it. */
  rowLeft: number;
  /** Left edge of the first element child. */
  leadLeft: number;
}

async function readRows(page: import("@playwright/test").Page): Promise<RowMetrics[]> {
  return page.evaluate(() => {
    const tree = document.querySelector('[role="tree"]');
    if (!tree) return [];
    // The board and automations rows are not rows of the column: each stands
    // alone above the pinned block and reserves no accordion box (LAYOUT-26,
    // card 058ea722).
    const standalone = '[data-testid="sidebar-board-generale"], [data-testid="sidebar-automations"]';
    const rows = Array.from(tree.querySelectorAll('[role="treeitem"]')).filter(
      (row) => !row.matches(standalone) && !row.closest(standalone),
    );
    return rows
      .map((row) => {
        const box = row.getBoundingClientRect();
        // A row hidden behind a collapsed section has no layout to measure.
        if (box.width === 0 || box.height === 0) return null;
        const children = Array.from(row.children).filter((el) => {
          const r = el.getBoundingClientRect();
          // The pending-action overlay is absolutely positioned over the whole
          // row: it is paint, not a column.
          const positioned = getComputedStyle(el).position === "absolute";
          return r.width > 0 && r.height > 0 && !positioned;
        });
        const lead = children[0];
        if (!lead) return null;
        return {
          name: (row.textContent ?? "").trim().slice(0, 40),
          rowLeft: Math.round(box.left * 10) / 10,
          leadLeft: Math.round(lead.getBoundingClientRect().left * 10) / 10,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
  });
}

test.describe("sidebar: the accordion column", () => {
  // The seeded chats open as tabs, so the tree has rows to measure (`openBaselineChats`).
  test.beforeEach(async ({ request }) => {
    await openBaselineChats(request);
  });

  test("ROWALIGN-01: no row opens with an empty accordion box", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-26" });
    test.info().annotations.push({ type: "spec", description: "ROWALIGN-01" });
    await goToApp(page);
    await expect(page.locator('[role="tree"]')).toBeVisible({ timeout: 15000 });
    expect((await readRows(page)).length, "no sidebar row was measurable").toBeGreaterThan(0);
    await expect(page.locator('[role="tree"] [data-row-chevron-slot="empty"]')).toHaveCount(0);
  });

  test("ROWALIGN-02: one start per depth level", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-26" });
    await goToApp(page);
    await expect(page.locator('[role="tree"]')).toBeVisible({ timeout: 15000 });

    const rows = await readRows(page);
    expect(rows.length, "no sidebar row was measurable").toBeGreaterThan(0);

    const byDepth = new Map<number, RowMetrics[]>();
    for (const row of rows) {
      const group = byDepth.get(row.rowLeft) ?? [];
      group.push(row);
      byDepth.set(row.rowLeft, group);
    }

    for (const [rowLeft, group] of byDepth) {
      const starts = [...new Set(group.map((r) => r.leadLeft))];
      expect(
        starts.length,
        `at depth (row left ${rowLeft}px) the rows start drawing at ${starts.length} ` +
          `different x: ${starts.join(", ")}. One column, one alignment. Rows: ` +
          group.map((r) => `${r.name}=${r.leadLeft}`).join(" | "),
      ).toBe(1);
    }
  });
});
// scratch: run me
