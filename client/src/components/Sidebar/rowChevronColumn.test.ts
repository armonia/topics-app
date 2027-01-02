/**
 * ONE ACCORDION COLUMN FOR THE WHOLE SIDEBAR, and it is read from the source.
 *
 * The report on the board (card 150ebafb): a row without an accordion starts
 * further left than a row that has one, so two alignments live in one column.
 * The cause was not a
 * wrong number, it was a MISSING BOX: the chevron lived inside `{hasChildren &&
 * (...)}` with no else branch, so a row without children reserved nothing and
 * its label began `ROW_CHEVRON_SLOT` + `ROW_GAP` = 20px left of its sister's.
 *
 * WHY A SOURCE TEST AND NOT A RENDER. Measuring `getBoundingClientRect().left`
 * needs layout, and layout needs a browser: jsdom/happy-dom are deliberately
 * not dependencies here (see `client/src/test/reactHarness.ts`), and a fake
 * layout would measure the fake. The live measurement exists and runs in a real
 * browser: `tests/e2e/sidebar-chevron-column.spec.ts` reads the `left` of every
 * label of the column and demands ONE value per depth. What this file adds is
 * the part that a browser cannot check cheaply: the STRUCTURE that produces
 * that single column, on every row family, including the ones no fixture
 * happens to render.
 *
 * SINCE 2026-09-03 (card 058ea722) the column exists only where something
 * opens: at the top of the tree, beside the project rows. A nested row, the
 * board row and a pinned tile reserve nothing, so the guarded `depth === 0`
 * around the empty box in the tree rows is the rule, not the defect this file
 * was written against (that one was a chevron with NO else branch at all).
 *
 * SINCE card 7a60e80e the column exists only on a row that HAS an accordion.
 * The project chevron moved to the right of its name (#3026), so the empty box
 * at the top of the tree aligned chats, terminals, browsers and utility rows
 * with nothing: they started 16px right of the project names and of the nav
 * tiles, and read as children of the project above them. No row reserves an
 * empty box any more.
 *
 * @covers LAYOUT-26
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROW_CHEVRON, ROW_CHEVRON_SLOT } from '../../lib/selectionStyles';

/** Tailwind's spacing scale: `n` is `n x 0.25rem`, i.e. `n x 4px`. */
const STEP_PX = 4;

/** The pixels a class of the shape `w-3` / `w-[18px]` is worth. */
function px(classes: string): number {
  for (const cls of classes.split(/\s+/).filter(Boolean)) {
    const m = /^w-(?:\[(\d+)px\]|(\d+))$/.exec(cls);
    if (!m) continue;
    return m[1] !== undefined ? Number(m[1]) : Number(m[2]) * STEP_PX;
  }
  throw new Error(`no 'w-' measure readable in "${classes}"`);
}

const HERE = import.meta.dir;

/** The files that draw the rows of the tree. */
const ROW_FILES = ['TopicItem.tsx', 'TopicTree.tsx', 'ProjectRowHead.tsx'];

function source(file: string): string {
  return readFileSync(join(HERE, file), 'utf8');
}

describe('the accordion column of the sidebar', () => {
  test('no row reserves an empty accordion box', () => {
    for (const file of ROW_FILES) {
      const reserved = source(file).match(/data-row-chevron-slot="empty"/g) ?? [];
      expect(
        reserved.length,
        `${file} draws ${reserved.length} empty accordion box(es): a row with nothing to open ` +
          'starts 16px right of the project names above it and reads as their child.',
      ).toBe(0);
    }
  });

  test('the reserved box declares a height, or nothing can see it', () => {
    // THE RATCHET UNDER 88a80f1aa. The empty branch is a span with no content:
    // with a width and no height it is 12x0, so it holds the column open and is
    // invisible to everything that reads the layout - the first measurable
    // child of the row becomes the NEXT one (18px on the Board row, 153px on a
    // chat), which is what the nightly of 27/08 measured, and a box of zero
    // height could never have taken a click either.
    //
    // The width is checked below and the class is shared by both branches, so
    // this is the half that has no other guard: a `self-stretch` deleted as
    // decoration puts ROWALIGN-01/02 back to red in a nightly, not here.
    expect(
      /(^|\s)(self-stretch|h-full|h-\[\d+px\]|h-\d+)(\s|$)/.test(ROW_CHEVRON_SLOT),
      `the reserved accordion box must declare a height ("${ROW_CHEVRON_SLOT}"): ` +
        'without one the empty branch is 12x0 and drops out of every measurement.',
    ).toBe(true);
  });

  test('the reserved box is the chevron box, not a second measure', () => {
    // If the empty box drifted from the box the chevron sits in, the column
    // would be back to two alignments - just with a smaller gap between them.
    expect(px(ROW_CHEVRON_SLOT)).toBe(ROW_CHEVRON);
  });
});
