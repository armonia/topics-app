/**
 * The leading columns of a sidebar row: the accordion slot and the glyph slot,
 * and how far they put a row's name from the edge. `selectionStyles.ts`
 * re-exports it.
 */
/**
 * THE TWO RESERVED COLUMNS CLOSE ON THEIR RIGHT, by half a row gap.
 *
 * {@link ROW_GAP} is the air between the PIECES of a row, two things that have
 * to breathe. The leading columns are not two things: they are two RESERVED
 * boxes, and on the most numerous row family (a chat) they are both EMPTY.
 * Paying the full content gap around a box that holds nothing is how the first
 * letter of every label ended up 60px from the edge (card 14c086a5).
 *
 * Four and not zero: where the boxes DO draw something (a project shows its
 * chevron then its favicon) the two inks would come within 2px and read as one.
 * Four leaves 6px, since the glyph box already carries 2px of air per side.
 *
 * IT IS THE GAP THAT PAYS, NOT THE BOXES AND NOT THE INDENT: the boxes keep the
 * width cards 150ebafb and 018fd91f gave them, so the sidebar keeps ONE name
 * column, and {@link SIDEBAR_INDENT_STEP} is untouched, so the tree still reads
 * as a tree. Result pinned in px by {@link SIDEBAR_LABEL_GUTTER_MAX}.
 *
 * A negative margin and not a smaller `gap`: the gap belongs to the row's flex
 * container and would move the TRAILING side too, where the commands live and
 * where nobody complained.
 */
export const ROW_LEAD_TIGHTEN = '-mr-1';

/**
 * THE GLYPH AT THE HEAD OF A ROW: one measure, and a slot that does not wobble.
 *
 * It was written by hand in four places, and the number chosen was the worst
 * possible: 13. Lucide draws in a 24 box with stroke 2, so at 13px the stroke is
 * 1.083px (it does not land on a pixel), while at 14 it is 1.167 and at 12
 * exactly 1. And in a 34 row a 13 glyph leaves (34-13)/2 = 10.5px above and
 * below: HALF a pixel, against the exact 10 of the neighbours already at 14 (the
 * project, the browser). A glyph half a pixel off the axis of the one above and
 * the one below is exactly what makes a column look crooked without anyone being
 * able to say why.
 *
 * {@link ROW_GLYPH_SLOT} is the other half: a container of FIXED width that
 * centres whatever glyph lands in it. Without it every row started its name at a
 * different x (the board 27px from the card's edge, a project at 48, a chat at
 * 8), three columns for the same thing. With the slot, board, utilities,
 * terminals and browsers share ONE name column, and a glyph that changes size
 * (Claude's icon against a terminal's) does not move it.
 *
 * 18px and not 14: the two px of air per side also hold the glyphs lucide draws
 * wider than their nominal ink, without touching the column.
 *
 * AND ONLY THE ROWS THAT DRAW A GLYPH RESERVE IT. It was the opposite for a
 * while (card 018fd91f: every row kept the box, glyph or not, so the sidebar
 * held ONE name column), and the owner reversed it twice, each time with a
 * screenshot: on 29/08 for the chat row, on 03/09 (card 058ea722) for the
 * project row without a favicon and the pinned row. The empty box IS the air
 * complained about: "the name must sit at the minimum distance, and move only
 * when there is the icon". So the column is now two: the rows with a glyph
 * (board, utility, terminal, browser, a project with a favicon, a pinned tile
 * with an icon) share one x, and the rows without start
 * `ROW_GLYPH_SLOT` + gap to their left. `rowLeadGlyph.ts` holds the rule for
 * the project row; `tests/e2e/sidebar-name-column.spec.ts` measures both
 * columns in the real DOM.
 *
 * A chat still draws NO leading glyph, and that decision is untouched: the
 * marks (Claude / Codex) belong to real agent sessions, never to a chat.
 */
export const ROW_GLYPH = 14;
export const ROW_GLYPH_SLOT = `w-[18px] self-stretch shrink-0 flex items-center justify-center ${ROW_LEAD_TIGHTEN}`;

/**
 * HOW FAR THE FIRST LETTER OF A ROW SITS FROM THE EDGE OF THE COLUMN, in px, at
 * the FIRST level. A ceiling, not a measure: a row may come in under it.
 *
 * Reported on 28/08 (card 14c086a5): "a lot of space in the sidebar tabs, left
 * of the labels, for nothing". Measured before touching anything, in the live
 * DOM, with a Range rect over the text node: a round 60px, on the board row as
 * on a chat. The sum: inset 6, row padding 8, accordion box 12, ROW_GAP 8,
 * glyph box 18, ROW_GAP 8, and on a chat the two boxes are EMPTY.
 *
 * It is 52 now, the two gaps between the reserved columns being worth 4 instead
 * of 8 (see {@link ROW_LEAD_TIGHTEN}). What did NOT pay: the indent per depth
 * ({@link SIDEBAR_INDENT_STEP}, which is how the hierarchy is read), the row
 * height, `truncate-tight`, and the width of the boxes.
 *
 * `tests/e2e/sidebar-label-gutter.spec.ts` measures it in the real DOM, because
 * nothing about this distance can be decided by eye: the change is 8px.
 *
 * Since 03/09 (card 058ea722) it is the ceiling of the rows WITH a glyph only:
 * a row without one draws no glyph box any more and comes in at
 * {@link SIDEBAR_LABEL_GUTTER_BARE_MAX}.
 * @knipignore used by e2e specs, outside the production graph
 */
export const SIDEBAR_LABEL_GUTTER_MAX = 52;

/**
 * THE SAME DISTANCE ON A ROW WITHOUT A LEADING GLYPH: inset 6, row padding 8,
 * accordion box 12, and the gap after it (8 less the 4 of
 * {@link ROW_LEAD_TIGHTEN}) = 30. This is "the minimum" the owner asked for on
 * 03/09: the accordion, one gap, the name. What separates it from
 * {@link SIDEBAR_LABEL_GUTTER_MAX} is exactly one glyph box plus its gap,
 * which is the only thing allowed to move a name to the right.
 * @knipignore used by e2e specs, outside the production graph
 */
export const SIDEBAR_LABEL_GUTTER_BARE_MAX = 30;

/**
 * THE ACCORDION SLOT — one box for every chevron that opens a sidebar row.
 *
 * There were three of them, measured in the live DOM: the project row carried a
 * 20px box with a 14px glyph (ink starting 3px past the row inset), a chat row
 * with children a 16px box with a 12px glyph (2px past), a pinned tile a 12px
 * box. Three columns for the same control, in a list where the rows sit one on
 * top of the other and nothing else marks that column: the chevrons read as
 * misaligned without anyone being able to say by how much.
 *
 * The box is EXACTLY the glyph, so the ink starts at the row inset ({@link
 * ROW_PX}) and nothing pads the space before the accordion.
 *
 * AND EVERY ROW RESERVES IT, accordion or not. The rule used to be the
 * opposite ("a row without an accordion reserves nothing, its content starts at
 * the inset"), and it bought 20px less dead space at the price of TWO
 * alignments in one column: a chat without children began 12px of slot plus
 * 8px of {@link ROW_GAP} left of its sister with children, in a list whose rows
 * sit one on top of the other. A column is read down, not row by row: the
 * saved air is invisible, the broken alignment is not. So a row with no
 * chevron renders the same empty box, and everything after the accordion
 * column starts at the same pixel.
 *
 * 12 and not 14: lucide draws in a 24 box with stroke 2, so at 12 the stroke is
 * exactly 1px — the same reasoning as {@link ROW_GLYPH}, one size down because
 * a chevron is a control, not the subject of the row.
 *
 * `tap-expand-y` and not `tap-expand`: the 44x44 projection would reach 16px
 * into the label and swallow the tap that opens the row. Height only steals
 * nothing from the neighbours (see index.css).
 */
export const ROW_CHEVRON = 12;
/**
 * `self-stretch` is load-bearing, and it is what makes the RESERVED slot real.
 *
 * The empty branch renders `<span aria-hidden>` with no content, so a plain
 * flex item collapses to height 0 while keeping its 12px width. It is still
 * there, still reserving the column — but anything measuring "the row's first
 * VISIBLE child" skips it, because a zero-height box is not visible. Measured:
 * the accordion column read 18px on the Board row (its glyph) and 153px on a
 * chat (its whole name block), i.e. two alignments reported on a column that
 * was actually aligned.
 *
 * That is not only a test-visibility problem: a zero-height box is invisible to
 * hit-testing too, so the reserved slot could never take a click meant for it.
 * Stretching it to the row's height makes the slot occupy what it reserves.
 */
export const ROW_CHEVRON_SLOT_BARE = 'w-3 self-stretch shrink-0 flex items-center justify-center';
/**
 * The accordion box AS A LIST ROW USES IT: the box above, closed on its right
 * by {@link ROW_LEAD_TIGHTEN}, because in a list the box leads a column and not
 * a piece of content. A CENTRED tile takes {@link ROW_CHEVRON_SLOT_BARE}
 * instead: in grid form the pinned tile mirrors the trigger's weight on the
 * other side to keep the identity in the middle, and a box that closes on one
 * side only would push that centre off by 2px.
 */
export const ROW_CHEVRON_SLOT = `${ROW_CHEVRON_SLOT_BARE} ${ROW_LEAD_TIGHTEN}`;
/** The column of the arrow, for a row's icon: arrow or icon, the name after it starts at one x. */
export const ROW_LEAD_SLOT = `${ROW_CHEVRON_SLOT} [&>svg]:shrink-0`;
/**
 * The same slot as a button: a box of 24 with a mouse (WCAG target size) and of
 * 44 under a finger, while the flow keeps the 8px the slot takes and the arrow
 * keeps its x: under a finger the box starts at the row's own edge, past which
 * it would be cut, and the arrow stays where it was inside it. Above the name,
 * whose edge the box overlaps.
 */
export const ROW_CHEVRON_HIT = 'relative z-10 pointer-fine:w-6 pointer-fine:-ml-1.5 pointer-fine:-mr-2.5 pointer-coarse:w-11 pointer-coarse:pr-4 pointer-coarse:-ml-2 pointer-coarse:-mr-7';
