/**
 * The phone's floating chrome: the room the scrollers keep for the rows that
 * float over them, the notices above the composer and the bottom button bar.
 * `selectionStyles.ts` re-exports it.
 */
/**
 * THE TOP ROW OF THE PHONE FLOATS OVER THE LIST, so the list needs to know how
 * much room to leave for it before it starts.
 *
 * Asked from a phone (card 1e015ad6): the top row must have no ground of its
 * own, so that the tabs scroll UNDER it and under the safe-area band, the way a
 * native list does. That only works if the row is out of the flow and the room
 * it needs lives INSIDE the scroller, as its padding: a padding on the column
 * itself would move the scroller down, and nothing would ever pass behind.
 *
 * Two names, one number, and the number is only ever written here: the sidebar
 * declares the property, the scrolling column reads it. On a desktop the header
 * floats too (23/12, `.sidebar-float` in index.css), and the property is its
 * height plus what its own air under its buttons leaves of {@link COLUMN_GAP}:
 * 0 with the tabs at the side (34 buttons in a 46 row, already one step), half
 * of it with the strip (34 in its 40 row).
 *
 * On a phone it is the safe area and one {@link COLUMN_GAP}: the home has no
 * top row (MOBILE-CHROME-07), so at rest the first row sits one step under the
 * status bar and the rows that scroll pass behind it.
 */
export const SIDEBAR_SCROLL_TOP_PROPERTY = '--sidebar-scroll-top';
/**
 * The same arrangement at the other end. The phone's button row has no ground
 * either (`MobileChromeBar`), so a column that stops where the row begins shows
 * a row sliced in half and nothing ever travels behind the buttons. The room the
 * row needs is therefore a spacer INSIDE the scroller: the last tab clears the
 * buttons at rest, and everything above it passes underneath. On a
 * desktop it is the measured height of the column's foot, which floats as well.
 */
export const SIDEBAR_SCROLL_BOTTOM_PROPERTY = '--sidebar-scroll-bottom';
/**
 * The same arrangement for the screens that fill the phone's main area. The app
 * root normally reserves the button row's band as padding, so a scroller stops
 * where the row begins. A screen that lists the pane ids in `BAND_OWNER_PANES`
 * (App) hands the band back: the root keeps none of it and publishes its height
 * here instead, and the screen spends it itself: a trailing spacer in its
 * scroller (`.scroll-under-chrome`), a lift on whatever floats above the bottom.
 * `0px` everywhere else, so every reader is a no-op off the phone and on the
 * screens that still let the root reserve the band.
 */
export const BAND_OWN_PROPERTY = '--mobile-band-own-h';

/** Where a list that runs under the composer is cut: one corner's radius above the field's lower edge, which hides the line. */
const BEHIND_FIELD_PX = 16;
/** From the pane's foot to the top of the panel over the field, on the chat's own root while there is one: the panel has no ground of its own, so the text ends above it. */
export const CHAT_STATUS_CUT_PROPERTY = '--chat-status-cut';
export const CUT_BEHIND_FIELD = `inset(0 0 max(var(${BAND_OWN_PROPERTY}, 0px) + max(var(--composer-gap), var(--sab) - var(--mobile-chrome-h, 0px)) + ${BEHIND_FIELD_PX}px, var(${CHAT_STATUS_CUT_PROPERTY}, 0px)))`;

/**
 * The phone's notices («Reconnecting…», unsent messages) float above the
 * composer of the chat in front instead of taking room under it: reserved
 * there, a notice that came and went pushed the field up by 69 px and put it
 * back, on every reload over a slow link (23/12). The chat publishes both on
 * the document (`useNoticeOverComposer`): the room the notices reserve at the
 * foot of the screen, and how high its composer block reaches.
 */
export const NOTICE_RESERVE_PROPERTY = '--mobile-notice-reserve';
export const NOTICE_LIFT_PROPERTY = '--mobile-notice-lift';
/** What the notices cover of the transcript, on the chat's own root. */
export const CHAT_NOTICE_PROPERTY = '--chat-notice-h';
/** What the notices cover, for that property: their height, or nothing when they stand elsewhere. */
export const chatNoticeHeight = (above: boolean): string => above ? 'var(--mobile-transport-h, 0px)' : '0px';
/** So far from the pane's foot, and above a notice when there is one. */
export const aboveChatNotice = (foot: number | string): string => `calc(${typeof foot === 'number' ? `${foot}px` : foot} + var(${CHAT_NOTICE_PROPERTY}, 0px))`;
/** How far the chat's work row stands over its composer block, on the chat's own root: written by the row while it is drawn (`ChatWorkRow`). */
export const CHAT_ROW_RISE_PROPERTY = '--chat-row-rise';
/** As `aboveChatNotice`, and over the work row: for what floats at the foot of the transcript. The transcript's own foot does not count it, so the row comes and goes without moving the text. */
export const aboveChatRow = (foot: number): string => aboveChatNotice(`${foot}px + var(${CHAT_ROW_RISE_PROPERTY}, 0px)`);
/** The notices' room alone: the foot of a chat, which has no row of buttons (MOBILE-CHROME-17). */
export const MOBILE_CHAT_FOOT_HEIGHT = `var(${NOTICE_RESERVE_PROPERTY}, var(--mobile-transport-h, 0px))`;
/** The buttons' row plus the notices, for every screen but a chat. */
export const MOBILE_FOOT_HEIGHT = `calc(var(--mobile-chrome-h, 0px) + var(${NOTICE_RESERVE_PROPERTY}, var(--mobile-transport-h, 0px)))`;
/**
 * Where the word of a bottom-row button starts: under the glyph, which is CENTRED
 * in the button. Half a 22px glyph (11) plus 2 of air. The word is out of flow so
 * it never moves the glyph off the centre of the button (MOBILE-GEOM-02).
 */
export const BAR_LABEL_TOP = 'calc(50% + 13px)';
/**
 * THE GLYPH OF A BOTTOM-ROW BUTTON, one measure for all five doors.
 *
 * Every door draws a 22 box with the same stroke, and every glyph is chosen so
 * its INK fills about the same square (20 of 22): the boxed or circled form of
 * each icon (search lens, square pen, square board, circle alert, circle face).
 * Before, two doors drew a bare frame (the board's three bars, the person) whose
 * ink was 15 wide against 20 for the others, so they read lighter and smaller.
 * The stroke is a step under lucide's default: at 22 the default 2 reads bolder
 * than the 13 word under it (iOS tab bars and Claude's app both pair a thin,
 * monochrome glyph with a small word). the phone baselines in `tests/visual` show it.
 */
export const BAR_GLYPH = { size: 22, strokeWidth: 1.75 } as const;
/** The face (avatar or initials) is a filled disc: it matches the INK square of
 *  the stroked glyphs (`h-5 w-5`, 20), not their 22 box, or it reads bigger. */
export const BAR_FACE_CLASS = 'h-5 w-5';

/** The phone bottom bar's one step: between its buttons, from the glass edge,
 *  and around the notice cards that float right above it. */
export const MOBILE_BAR_STEP = 6;
