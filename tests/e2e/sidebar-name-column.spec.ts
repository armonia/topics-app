/**
 * ONE NAME COLUMN IN THE SIDEBAR, measured in the live DOM.
 *
 * Reported on the board (card 018fd91f): with the accordion column already
 * made one, the names still started at three different x. Measured at the
 * default 256px sidebar: a chat name at 34px from the edge, a project name at
 * 56, a board / utility / terminal / browser name at 60. Nothing looked wrong
 * on any single row, which is what a crooked column does.
 *
 * WHY THIS FILE EXISTS NEXT TO `sidebar-chevron-column.spec.ts`. That one reads
 * `[role="treeitem"]` and compares the FIRST CHILD of each row. A project row
 * is not a treeitem (it is a long-press row), so ROWALIGN-01/02 never compared
 * a project against a chat: the very pair the report is about was outside the
 * measurement. Here the subject is the NAME, marked `data-row-name`, whatever
 * element renders the row around it.
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { seedFileProject, cleanupFileProject, type FileProject } from "./helpers/file-project";
import { createTopic, resetPaneStore, cleanupAll } from "./helpers/api-fixtures";

hermetic(test);

/** One sidebar name, as the browser laid it out. */
interface NameMetrics {
  /** `chat` or `project`, only to make a red readable. */
  kind: string;
  /** The text itself, truncated. */
  text: string;
  /** Left edge of the name. */
  left: number;
  /** Left edge of the row card holding it: rows of the same depth share it. */
  rowLeft: number;
  /** The row draws a leading glyph box (`data-row-glyph-slot`): a favicon, a
   *  board / terminal / browser glyph. Only these rows pay the glyph column. */
  hasGlyph: boolean;
}

async function readNames(page: import("@playwright/test").Page): Promise<NameMetrics[]> {
  return page.evaluate(() => {
    const sidebar = document.querySelector('[role="tree"]')?.closest("aside, nav, div");
    const scope = sidebar ?? document.body;
    return Array.from(scope.querySelectorAll("[data-row-name]"))
      .map((el) => {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) return null;
        // The row card: the nearest ancestor that carries the row's own left
        // edge, i.e. the depth. Chats nest, projects do not.
        const row = el.closest('[role="treeitem"], [data-project-row], li, div[class*="group"]');
        const rowBox = (row ?? el).getBoundingClientRect();
        // The glyph box that precedes THIS name: a SIBLING of the name, or of
        // the block that holds it, never a descendant of the row card (a
        // project's card contains its child rows, and those have glyphs of
        // their own). Three levels up is the deepest a name sits: the
        // terminal's name lives in a block under the row's button.
        let hasGlyph = false;
        for (let node: HTMLElement | null = el as HTMLElement, depth = 0; node && depth < 3; node = node.parentElement, depth++) {
          if (node.parentElement?.querySelector(":scope > [data-row-glyph-slot]")) { hasGlyph = true; break; }
        }
        return {
          kind: el.getAttribute("data-row-name") ?? "?",
          text: (el.textContent ?? "").trim().slice(0, 30),
          left: Math.round(box.left * 10) / 10,
          rowLeft: Math.round(rowBox.left * 10) / 10,
          hasGlyph,
        };
      })
      .filter((n): n is NonNullable<typeof n> => n !== null);
  });
}

test.describe("sidebar: the name column", () => {
  // A PROJECT ROW HAS TO EXIST, and under `hermetic` none does: the world
  // starts empty, so the sidebar carried one name (the chat) and the check
  // below - which compares a chat name with a PROJECT name - could never see
  // its own subject. It failed with "no sidebar name was measurable", which
  // reads like a broken selector and was instead an empty world.
  let project: FileProject;
  test.beforeAll(async ({ request }) => {
    project = await seedFileProject(request, "name-column");
  });
  test.afterAll(async ({ request }) => {
    await cleanupFileProject(request, project);
  });

  test("ROWALIGN-03: rows that draw a glyph share one column; rows without one start left of it", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-27" });
    // ONE CHAT WITH A CHOSEN COLOUR AND ONE WITHOUT, both open so their rows
    // exist. The colour dot (TOPIC-02) used to take a column of its own and
    // pushed the colored chat's name 14px right of the plain one's: the very
    // crooked column this test guards, born from a decoration.
    const stamp = Date.now();
    const colored = await createTopic(request, `ROWALIGN-colour-${stamp}`, { color: "#059669" });
    // `createTopic` opens each one's tab on top of the seeded project's pane:
    // `resetPaneStore` here would close the project and lose the other half
    // of the comparison.
    const plain = await createTopic(request, `ROWALIGN-plain-${stamp}`);
    await goToApp(page);
    // `.first()`: with a project seeded the sidebar carries a second tree (the
    // project's own), and a bare locator is a strict-mode violation.
    await expect(page.locator('[role="tree"]').first()).toBeVisible({ timeout: 15000 });

    // The dot is drawn before anything is measured: a run where it never
    // rendered would compare two plain rows and pass for the wrong reason.
    const sidebar = page.locator('[aria-label="Topics sidebar"]');
    await expect(sidebar.locator(`[aria-label="ROWALIGN-colour-${stamp}"] [data-topic-color]`)).toBeVisible({ timeout: 10000 });
    await expect(sidebar.locator(`[aria-label="ROWALIGN-plain-${stamp}"] [data-row-name="chat"]`)).toBeVisible();
    // A project row keeps its favicon slot while the icon probe is in flight
    // (`projectGlyphSlotShown`: only a settled «none» drops it). Measured
    // before the probe answered, the seeded project read glyph=true. Wait for
    // the answer: the project's favicon slot is gone once it says «none».
    await expect(sidebar.locator('[data-row-name="project"]').first()).toBeVisible();
    await expect(sidebar.locator('[data-row-glyph-slot="favicon"]')).toHaveCount(0, { timeout: 10000 });

    const names = await readNames(page);
    expect(names.length, "no sidebar name was measurable").toBeGreaterThan(1);

    // The two chats, colored and plain: their names start at the same x.
    const chatLeft = (prefix: string) => names.find((n) => n.kind === "chat" && n.text.startsWith(prefix))?.left;
    const colorLeft = chatLeft("ROWALIGN-colour-");
    const plainLeft = chatLeft("ROWALIGN-plain-");
    expect(colorLeft, "the colored chat's name was measured").toBeDefined();
    expect(plainLeft, "the plain chat's name was measured").toBeDefined();
    expect(colorLeft, `the colour dot moved the chat name: ${colorLeft} against ${plainLeft}`).toBe(plainLeft);

    // Top level only: the indent step per depth is a WANTED difference, and it
    // is guarded elsewhere. The shallowest row left is the top level.
    // The nav row's tiles (LAYOUT-43) centre a label under a glyph: they are
    // not rows of the name column, so they are not measured here.
    const NAV_TILES = new Set(["automations", "agents", "board"]);
    const rows = names.filter((n) => !NAV_TILES.has(n.kind));
    const top = Math.min(...rows.map((n) => n.rowLeft));
    const topNames = rows.filter((n) => Math.abs(n.rowLeft - top) < 1 || n.kind === "project");

    // REVERSED ON 29/08. allow-italian: «vedo ancora spazio prima delle label nelle tab della sidebar»
    // The one shared column was bought with an empty box
    // in front of every chat name, and that box is the space complained about.
    // REVERSED AGAIN ON 03/09 (card 058ea722) for the project row: a project
    // without a favicon draws no box either, so what decides the column is
    // no longer the KIND of the row but whether it DRAWS a glyph. What is
    // left to guard is the half that still holds: the rows that do draw one
    // must agree with each other, so the column they form is a column and not
    // a scatter; the rows that draw none start strictly left of it.
    const withGlyph = topNames.filter((n) => n.hasGlyph);
    const glyphStarts = [...new Set(withGlyph.map((n) => n.left))];
    expect(
      glyphStarts.length,
      `rows with a leading glyph start at ${glyphStarts.length} different x: ` +
        `${glyphStarts.join(", ")}. Names: ` +
        withGlyph.map((n) => `${n.kind}:${n.text}=${n.left}`).join(" | "),
    ).toBeLessThanOrEqual(1);

    // And the rows without a glyph start STRICTLY left of them - the space is
    // gone, not moved. The seeded project has no favicon, so it is one of them
    // and this branch cannot go quietly green on an empty set.
    const bare = topNames.filter((n) => !n.hasGlyph);
    expect(bare.length, "no glyph-less row was measurable: " + topNames.map((n) => `${n.kind}:${n.text}`).join(" | ")).toBeGreaterThan(0);
    expect(
      bare.some((n) => n.kind === "project"),
      "the seeded project (no favicon) must draw no glyph box: " + topNames.map((n) => `${n.kind}:${n.text} glyph=${n.hasGlyph}`).join(" | "),
    ).toBe(true);
    // Since LAYOUT-43 a project's accordion trails its title, so a bare
    // project name opens its card: never right of a bare chat name. Each kind
    // still starts at ONE x, as every bare name did on main.
    const bareProjects = bare.filter((n) => n.kind === "project");
    const bareChats = bare.filter((n) => n.kind !== "project");
    expect(bareChats.length, "the seeded plain chat must draw no glyph box: " + topNames.map((n) => `${n.kind}:${n.text} glyph=${n.hasGlyph}`).join(" | ")).toBeGreaterThan(0);
    const projectStarts = [...new Set(bareProjects.map((n) => n.left))];
    expect(projectStarts.length, `bare project names start at ${projectStarts.join(", ")}`).toBe(1);
    expect(projectStarts[0]!, "a bare project name starts right of the bare chats").toBeLessThanOrEqual(Math.min(...bareChats.map((n) => n.left)));
    const bareStarts = [...new Set(bareChats.map((n) => n.left))];
    expect(
      bareStarts.length,
      `rows without a glyph start at ${bareStarts.length} different x: ${bareStarts.join(", ")}. Names: ` +
        bare.map((n) => `${n.kind}:${n.text}=${n.left}`).join(" | "),
    ).toBeLessThanOrEqual(1);
    if (glyphStarts.length) {
      expect(
        bareStarts[0]!,
        `a row without a glyph starts at ${bareStarts[0]}, a row with one at ${glyphStarts[0]}: ` +
          "the empty leading box must be gone.",
      ).toBeLessThan(glyphStarts[0]!);
    }
    await cleanupAll(request, { topics: [colored.id, plain.id] });
  });

  // ROWNAME-TITLE: a truncated chat name has to stay READABLE on hover. The
  // name span (`data-row-name="chat"`) carries `title={topic.name}`; without it
  // TooltipDelegate (which reads the nearest `[title]`) had nothing to show and
  // a long name clipped by the column was simply lost.
  test("ROWNAME-TITLE: a chat name exposes its full text via title", async ({ request, page }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-27" });
    const longName = `E2E-VeryLongTopicNameThatCertainlyTruncatesInTheSidebar-${Date.now()}`;
    const topic = await createTopic(request, longName);
    // A chat row renders in the sidebar only with an open tab.
    await resetPaneStore(request, [topic.id]);
    await goToApp(page);

    const nameSpan = page
      .locator('[data-row-name="chat"]')
      .filter({ hasText: /E2E-VeryLongTopicName/ })
      .first();
    await expect(nameSpan).toBeVisible({ timeout: 15000 });
    await expect(nameSpan).toHaveAttribute("title", longName);

    await cleanupAll(request, { topics: [topic.id] });
  });
});
// scratch: run me
