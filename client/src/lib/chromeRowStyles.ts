/**
 * The geometry of the chrome rows: the inset of a tab from its panel, the
 * buttons drawn as tabs, the box of a row's trailing command, the reserves of
 * the strip and the height of the bar. `selectionStyles.ts` re-exports it.
 */
import type { CSSProperties } from 'react';

/**
 * The single horizontal inset (px) of a list of tabs/rows from its panel edge —
 * SHARED by the sidebar AND the tab bar so the two lists line up at the sides
 * AND so a list item's side gap equals a tab's TOP/BOTTOM gap (the spacing reads
 * the same horizontally and vertically). 6px = the vertical breathing room
 * around a tab in the tab bar: the chrome row is 40px tall, a tab is 28px, so
 * (40 − 28) / 2 = 6px above and below each tab. Matching that exactly is why it
 * is 6 and not the old 4 (`py-1`, which is only part of that gap) or 8.
 * Used as: the sidebar card's edge margin (the `mx-1.5` class in `sidebarRowCard`
 * is its class-equivalent), the depth-0 base for sidebar row indentation, and
 * the tab strip's left/right padding (PaneTabBar). Keep them all in step here.
 */
export const ROW_INSET = 6;

/**
 * A chrome BUTTON drawn as a tab of the column: the bell, search, «+» and the
 * column's toggle in the sidebar header (25/11, the owner: "all the
 * notification and sidebar buttons [must] have the tabs' behaviour, size and
 * colours"). A row's height and a row's corner, never narrower than it is
 * tall; an icon-only one is square ({@link TAB_BUTTON_SQUARE}), one with a
 * shortcut grows to hold it. Its ground comes from {@link tabButton}.
 *
 * The height is {@link TAB_BUTTON_H}, a row's WITHOUT the `coarse:` step of
 * {@link ROW_H}: the rows these buttons sit in (the sidebar header, the
 * window's title row) are 40px from 768px up whatever the pointer, and the
 * column's drag minimum counts 34px buttons. A 44px button on a touch laptop
 * would stick out of the row and, on Windows, run under Search.
 *
 * It replaces the raised, always-visible control ({@link RAISED_CONTROL}) in
 * that header: a tab has no ground at rest, so neither does a button beside
 * the tabs.
 */
export const TAB_BUTTON_H = 'h-11 md:h-[34px]';
export const TAB_BUTTON =
  `${TAB_BUTTON_H} min-w-11 md:min-w-[34px] rounded-lg flex items-center justify-center flex-shrink-0 transition-colors duration-instant`;
export const TAB_BUTTON_SQUARE = 'w-11 md:w-[34px]';
/** One of two that are a pair (back and forward): as tall, 28 wide and touching,
 *  56 together. Two squares would push the «+» out of the column's 256. */
const PAIRED_BOX = 'w-7 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors duration-instant';
export const TAB_BUTTON_PAIRED =
  `${TAB_BUTTON_H} ${PAIRED_BOX}`;
/** The same pair in the row of a strip, whose buttons are 28 tall. */
export const ROW_BUTTON_PAIRED = `h-7 ${PAIRED_BOX}`;
/** {@link TAB_BUTTON_H} from 768px up, as a number for the row arithmetic. */
export const TAB_BUTTON_PX = 34;

/**
 * THE CHROME ROW WITH THE TABS AT THE SIDE: a tab, and one step above and
 * below it (26/11, the owner: the header's icons and the open project's tab
 * "do not have spacing between them and at the sides consistent on all 4
 * sides"). Everything that row holds is a tab or a tab button, 34: the
 * sidebar header's four, the title tab, the project's commands. The row was
 * the strip's 40, so they kept 3 above and below against 6 at the sides and
 * between them. 34 + 2 x ROW_INSET = 46, and the step is one number on all
 * four sides.
 *
 * With the strip on top the row stays {@link CHROME_BAR_H}: it holds the
 * strip's 28px tabs, which are already one step from every edge of it. The
 * native lights follow whichever row is under them (`setTrafficLightsRow` in
 * `lib/shell/window.ts`, `TRAFFIC_LIGHTS_ROW_PX` in the shell's `lib.rs`).
 */
export const CHROME_ROW_SIDE_PX = TAB_BUTTON_PX + 2 * ROW_INSET;

/**
 * THE BOX OF A COMMAND AT THE END OF A ROW: one, for every row.
 *
 * Attilio, 07/08: "the button to tick a tab and close it is too small and, what
 * is more, not even aligned with the plus buttons on the projects". There were
 * four different sizes on the same track, visible only with the rows one above
 * the other, which is how the sidebar is looked at:
 *   · chat, archive command on desktop            28px (`w-7 h-7`)
 *   · project, archive circle and "+"             24px (`w-6 h-6`)
 *   · terminal and browser, close circle          24px, plus `mr-1`
 *   · the tab bar's "+"                           24px
 * Four different columns on the right, and the smallest was the very gesture
 * that CLOSES something.
 *
 * 28px above 768px: as much as a tab of the bar (`h-7`) and as much as the 34
 * row can hold without the card's `overflow-hidden` cutting it. 36px below
 * without a finger; with a finger, below 768px, the full 44 of the iOS
 * guidelines (10/12: the measured box, not only the `tap-expand-y` area, is the
 * target). The glyph inside stays small: the target grows, not the drawing.
 *
 * IT HOLDS IN THE TAB BAR TOO, and the two sizes are the tab's because both now
 * follow the SAME breakpoint. For one round the bar's command was shrunk to a
 * fixed 28 to get the vertical air back: wrong twice. First, "you made the
 * buttons smaller but you should not have" (Attilio, 09/08): the defect was
 * horizontal. Second, the 2px of air measured did not come from the box but from
 * a DISAGREEMENT OF PREDICATE: the tab chose its height with `isTouch` (JS) and
 * the command with the `md:` breakpoint (width), so in a narrow window WITHOUT
 * touch (a shrunk desktop, and the measuring probe) the tab was 28 and the
 * command 36 in the same row. Now the tab is `h-9 md:h-7` too: height is a
 * LAYOUT question and width decides it, as `useMobile` says ("touch affordance
 * -> isTouch; how many columns -> width"). `isTouch` stays where it is really
 * needed: long-press, native drag, commands hover would hide.
 */
export const ROW_ACTION_BOX = 'w-9 h-9 md:w-7 md:h-7 coarse:max-md:w-11 coarse:max-md:h-11';

/**
 * HOW FAR THE COMMAND STANDS FROM THE ROW'S EDGE: it is {@link ROW_INSET}, not
 * the vertical breathing room.
 *
 * It was `chromeRowInset(box)`: 2 with a finger, 6 with the mouse. So on the
 * phone the "+" and the button that reopens the column stood TWO pixels from the
 * edge, stuck to it, while the strip without a command stops at 6
 * (`pl-1.5`/`pr-1.5`). The edge is a HORIZONTAL fact and already has its number:
 * the one that keeps every column row and every tab off their edge. The vertical
 * air is another thing and is not chosen: the row leaves it.
 *
 * The classes are written IN FULL and not composed in a template: Tailwind
 * generates utilities by reading the sources as TEXT, so a `right-[${n}px]`
 * yields no rule and the button would end up at `right: 0`. The arithmetic does
 * not hang on a comment though: `selectionStyles.test.ts` recomputes it,
 * comparing these literals with `ROW_INSET`, and fails as soon as they part.
 */
export const CHROME_ROW_ACTION_INSET = 'right-[6px]';
/**
 * WHERE THE STRIP STOPS: edge + command + air equal to the edge's.
 *
 * `ROW_INSET + box + ROW_INSET`: 6+36+6 = 48 with a finger, 6+28+6 = 40 with
 * the mouse. All three pieces are there and none is rounded: the command stands
 * 6 from the edge (CHROME_ROW_ACTION_INSET), takes its box, and the tab stops
 * another 6 before it.
 *
 * They used to be `box + chromeRowInset(box)` = 38 with a finger and 34 with the
 * mouse, the VERTICAL reused as horizontal: the strip ended EXACTLY on the edge
 * of the command's box, zero air between tab and button. "The + and open sidebar
 * … without the right air against the edges and the tabs" (Attilio, 09/08): the
 * two defects were these two, the same mistake seen from two sides.
 *
 * The reserve changes with the breakpoint because the box does
 * ({@link ROW_ACTION_BOX}: `w-9` below 768px, `md:w-7` above), hence the
 * `base + md:` form. Literals for the usual reason (Tailwind reads the source as
 * text), recomputed by `selectionStyles.test.ts` against `ROW_ACTION_BOX_PX` and
 * `ROW_INSET`.
 */
export const CHROME_ROW_ACTION_RESERVE = 'pr-[48px] md:pr-[40px]';
/**
 * THE SAME ROOM, MIRRORED, which it was not before.
 *
 * At the head of the strip is the command that reopens the column, at its tail
 * the "+": twin buttons, same box and same inset (`CHROME_ROW_ACTION_INSET` and
 * its left twin already say so). The reserve was written in two grammars though:
 * on the right this constant, which follows the box; on the left an inline
 * `paddingLeft: 30` in PaneTabBar, a fixed number, equal on both breakpoints,
 * following nothing.
 *
 * Measured on screen: strip `padding-left: 30px` against `padding-right: 34px`
 * with the mouse, and 30 against 38 with a finger. So the first tab stood 4px
 * (desktop) and 8px (touch) closer to its command than the last one to the "+":
 * "they should have equal air around them, also with respect to the tabs at the
 * start and end of the scroll" (Attilio, 09/08).
 *
 * Literals for the same reason as the other: Tailwind reads the source as text.
 * And like the other, `selectionStyles.test.ts` recomputes both numbers from the
 * box and the inset, so they can no longer part silently.
 *
 * Under a finger the box grows to 44 ({@link ROW_ACTION_BOX}): 48 put the
 * phone's title 2px under the button that opens the column (23/12).
 */
/** Back and forward beside the command that reopens the column (NAV-TRAIL-02), and
 *  the step after them. From 768 up: on the phone the title holds back alone.
 *  @internal the classes below spell it out, and the test holds them to it. */
export const NAV_ARROWS_ROOM = 2 * 28 + ROW_INSET;
export const CHROME_ROW_ACTION_RESERVE_LEFT = 'pl-[48px] md:pl-[102px] coarse:max-md:pl-[56px]';
/**
 * The same room on the title row, where the command that reopens the column
 * is a tab button ({@link TAB_BUTTON}: 44 with the finger, 34 with the mouse)
 * like the title tab beside it: ROW_INSET + box + ROW_INSET, 56, and from 768 up
 * {@link NAV_ARROWS_ROOM} more, 108.
 * `selectionStyles.test.ts` recomputes both from the box.
 */
export const CHROME_ROW_TAB_RESERVE_LEFT = 'pl-[56px] md:pl-[108px]';

/**
 * THE TABS' ROW, ONCE, and now that it is a glass it counts double.
 *
 * It was the same string copied in five places (four branches of `GroupLayout`,
 * one in `StandaloneChatGroup`). While it was "a row with a line under it" the
 * copy cost little; now it also carries the `absolute` positioning of
 * `.pane-chrome-bar`, and a branch that forgets it is not an aesthetic
 * difference: it is a bar that goes back into the flow and pushes the pane down
 * by 40px while its sisters do not.
 *
 * Whoever mounts it must do TWO things, neither optional:
 *  1. give `relative` to the card that holds it (without it the bar anchors to
 *     the first positioned ancestor, which is another cell);
 *  2. declare {@link CHROME_BAR_H_VAR} on the same card: both the inset of the
 *     panes that do NOT pass under it (`paneCellTopInset`) and the gap at the top
 *     of the conversation (Virtuoso's `Header`) read it from there.
 */
export const CHROME_BAR = 'pane-chrome-bar chrome-glass flex items-center h-11 md:h-10 flex-shrink-0 overflow-hidden min-w-0';

/** The chrome row's height as a CSS variable, to put on the card that owns the
 *  bar. `h-10` = 40, below 768px {@link CHROME_BAR_PHONE_H} = 44 (`h-11`: the 44
 *  TAB_BUTTONs stuck out by 2px); {@link CHROME_ROW_CONTENT_H} is the same number: `selectionStyles.test.ts` ties them. */
export const CHROME_BAR_H = 40;
export const CHROME_BAR_PHONE_H = 44;
export const CHROME_BAR_H_VAR = { '--chrome-bar-h': 'var(--chrome-row-h)' } as CSSProperties;
/**
 * The phone's title row (MOBILE-CHROME-15): the same 44 plus the status bar,
 * which the bar takes in. The cell starts at the top of the glass, so what
 * scrolls goes on behind the clock under the one veil the bar has. The height
 * and the variable go together, as everywhere else in this family.
 */
export const CHROME_BAR_PHONE = 'pane-chrome-bar chrome-glass flex items-center h-(--chrome-bar-h) pt-(--sat) flex-shrink-0 overflow-hidden min-w-0';
export const CHROME_BAR_PHONE_STYLE = { '--chrome-bar-h': 'calc(var(--chrome-row-h) + var(--sat, 0px))' } as CSSProperties;
/**
 * The same row with the tabs at the side ({@link CHROME_ROW_SIDE_PX}): 46. Only
 * the title row of a desktop cell wears it, a branch that never renders below
 * the layout's 768 (`useLayoutMobile`, a width and not a finger: a touch tablet
 * at 900 gets the desktop layout, and this row with it), so its variable can be
 * written inline like the strip's. The `md:` restates that 768 in CSS for the
 * frame between a resize and the flag catching up.
 */
export const CHROME_BAR_SIDE =
  'pane-chrome-bar chrome-glass flex items-center h-11 md:h-[46px] flex-shrink-0 overflow-hidden min-w-0';
export const CHROME_BAR_SIDE_STYLE = { '--chrome-bar-h': `${CHROME_ROW_SIDE_PX}px` } as CSSProperties;
/** The desktop chrome row for where the tabs are: the strip's, or the side's. */
export function chromeRowPx(strip: boolean): number {
  return strip ? CHROME_BAR_H : CHROME_ROW_SIDE_PX;
}
/** The row the native traffic lights centre on, the height the client sends
 *  the shell: the phone layout's 44 (a narrow window), otherwise the desktop
 *  row of the tabs' placement. */
export function trafficLightsRowPx(phone: boolean, strip: boolean): number {
  return phone ? CHROME_BAR_PHONE_H : chromeRowPx(strip);
}
export const CHROME_BAR_SUB =
  'pane-chrome-bar chrome-glass flex items-center h-11 md:h-[34px] flex-shrink-0 overflow-hidden min-w-0';
/** The variable, for the card that owns a subordinate bar. It goes INSTEAD of
 *  {@link CHROME_BAR_H_VAR}: an inline style beats the class, so the two
 *  together would leave the row at 40 with the ink hanging at the top. */
export const CHROME_BAR_SUB_H_CLASS = '[--chrome-bar-h:44px] md:[--chrome-bar-h:34px]';

/**
 * THE BAR HAS ALREADY BEEN STEPPED OVER: from here down it is not reserved again.
 *
 * `--chrome-bar-h` exists because `.pane-chrome-bar` is ABSOLUTE (it takes no
 * room in the flow), so whoever sits under it has to make its own: the cells with
 * the inset (`paneCellTopInset`) and the conversation with the gap at the top.
 * One number, two readers.
 *
 * Then a third element arrived IN BETWEEN: the project's command row, which is in
 * the flow and steps over the bar by itself with `mt-[var(--chrome-bar-h)]`. From
 * then on there were three readers and the sum was made TWICE: the row moved
 * down by 34, and the cell under it added another 34 for a bar that had nothing
 * above its head any more.
 *
 * MEASURED on the real window, dark, at 1720x1410: between the end of the three
 * commands (y=105) and the first pixel of content (y=144) there were
 * THIRTY-EIGHT pixels of nothing. "There was a random extra row though"
 * (Attilio, 10/08): it was not a row, it was the same bar counted twice.
 *
 * So the rule is: whoever has already stepped over the bar ZEROES it for what is
 * below. It holds for both readers together, and it is right that it switches
 * both off: if there is a row between the bar and the chat, the chat no longer
 * passes under the bar and its gap is not needed either.
 */
export const CHROME_BAR_CONSUMED = '[--chrome-bar-h:0px]';

/**
 * The DRAWN diameter of the "done / close" circle (`PendingActionRing`). It was
 * 14 in a box of 24: a dot. At 16 inside {@link ROW_ACTION_BOX} it stays a thin
 * ring with its air around it, and you see what you are about to touch.
 */
export const ROW_ACTION_GLYPH = 16;
