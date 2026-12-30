/**
 * The type of a tab's label and of a surface's name used as a title. Part of the
 * selection grammar: `selectionStyles.ts` re-exports it.
 */
/**
 * THE TEXT OF A TAB, wherever a tab shows up: the pane bar, the pinned tile, a
 * project's row in the column.
 *
 * These were three typographies for three presentations of the SAME thing
 * (measured: the tab 11px medium, the tile 11px regular, the project row 13px
 * medium), plus three different colours at rest. "The project tabs are still
 * grey and differ in weight too, let's align everything" (Attilio, 08/08).
 *
 * Three decisions, one reason behind all of them:
 *
 *  · **13px**, the LARGEST of the three and not a halfway compromise: the
 *    complaint was that the type looks small, so it goes up.
 *  · **medium** for all: weight is not a way of saying "this one matters less",
 *    it is part of the face's identity.
 *  · **full ink** for all. Which tab is current is the SURFACE's job: that is
 *    the rule the styles already declare ("at rest the card is transparent, so
 *    only the current/hovered/needy row reads as a filled tab"). Dimming the
 *    text too said the same thing twice, and said it badly the second time: a
 *    resting tab became unreadable from a distance.
 *
 * Whoever needs another tone (a fully archived project, a row inside an
 * attention fill) adds it AFTER, overriding: this is the base, not the last word.
 */
/*
 * AND THERE ARE TWO SIZES, BECAUSE THERE ARE TWO SCREENS, not two kinds of surface.
 *
 * Above it says "13px, the LARGEST of the three". True among those three, but one
 * was missing: the column's ROWS, which did not pass through here and were already
 * `text-body-lg md:text-prose` (TopicItem, TopicTree). So on the phone a row was
 * 14 and the pinned tile beside it 13, measured at 390x844, in the same column,
 * one above the other.
 *
 * They align UPWARDS, not down: the complaint behind this block was that the type
 * looks small, so it is the tile that moves to 14, not the row that drops to 13.
 * On the desktop all stay 13, where that number had already been chosen and measured.
 */
/**
 * SIZE AND WEIGHT, WITHOUT THE COLOUR: the two axes have to be kept apart.
 *
 * `TAB_LABEL` also carries `text-app-text`, which is fine for a tab or a tile,
 * which pick their tone there. It is not fine for the tree's ROWS: there the tone
 * comes from `sidebarRowCard` according to the state (`text-app-text-secondary`
 * at rest, `text-app-text` when open, `text-inherit` on an attention fill). With
 * both strings on one element they BOTH end up in `class`, and at equal
 * specificity the winner is whatever the bundle emits last, not what comes later
 * in the string. It is the bug `sidebarRowCard` documents at its head ("the order
 * of the string is not the cascade"), where it had cost four states painted with
 * a single ground.
 *
 * So: whoever has its own tone takes {@link TAB_LABEL}, whoever computes it takes
 * this one. One axis at a time.
 */
/**
 * `leading-5` is NOT cosmetics: it is what makes the vertical centring a WHOLE
 * number. Without an explicit line height the label inherits the body's (1.5),
 * that is 19.5px on a 13px face, and in a 28px tab the sum is
 * (28 - 19.5) / 2 = 4.25. The text line is born on a quarter pixel: the
 * rasteriser smears it over two sub-pixel rows and the text reads "slightly
 * higher" and softer, which is exactly the defect reported ("the tab's text is
 * not well centred vertically", Attilio, 10/08). With 20 the sum is a round 4 in
 * a 28 tab, 8 in a 36 one and 7 in the 34 sidebar row, the three surfaces that
 * share this class.
 *
 * 20 and no less: `truncate` brings `overflow:hidden`, and a line height tighter
 * than the face cuts the descenders (it happened already, see the note on
 * truncate + leading-none). 1.21em of Inter at 14px make 16.9 < 20.
 *
 * AND THE HALF PIXEL THAT REMAINS CANNOT BE TAKEN AWAY. With the baseline on a
 * whole pixel, the rectangle the eye calls "the label" (cap height down to the
 * baseline) still sits below the row's axis, because its centre is half a cap
 * height from the baseline. Measured with `tests/manual/win-label-ink.js`, a
 * 28px tab and a 13px face:
 *
 *   Windows, Segoe UI    ascent 14  descent 3  cap 9.00   +0.50
 *   macOS,  system-ui    ascent 13  descent 3  cap 9.16   +0.42
 *
 * That is the reported defect ("the label of the sidebar tabs is not vertically
 * aligned", Windows, 30/08). The obvious cure - `text-box-edge: cap alphabetic`,
 * the same trim that centres the digit of the count pill in `cap-box` - REALLY
 * DOES REMOVE IT (measured: 0.00 on both engines, tails intact with 0.35em of
 * padding), and in exchange the baseline is born on a half pixel:
 * `tab-label-baseline.spec.ts` goes red on LABEL-1 and LABEL-2, which is the
 * worse defect already cured here once (the text reads higher and softer).
 *
 * This is not a choice between two tastes, it is arithmetic: the centre of the
 * cap box sits `cap/2` from the baseline, and with a cap of 9 (Windows) or 9.16
 * (macOS) that point lands on a half pixel whenever the baseline lands on a
 * whole one. No card height and no line height reconcile them, because on macOS
 * the cap height is not even an integer. So the grid wins and the half pixel
 * stays: whoever reopens this, reopen it holding these numbers.
 */
export const TAB_LABEL_TYPE = 'text-body-lg md:text-prose font-medium leading-5';
export const TAB_LABEL = `${TAB_LABEL_TYPE} text-app-text`;
/**
 * A surface's name used as a title (the phone's header, the desktop cell's
 * title tab): it wraps to a second line instead of truncating, then ellipsis.
 * `leading-tight` is what makes two lines fit the 40px phone row and the 34px
 * title tab without growing either.
 */
export const TITLE_WRAP = 'line-clamp-2 break-words whitespace-normal leading-tight';
/** The phone header's title: `TAB_LABEL`'s type without its `leading-5`, so
 *  the wrap's `leading-tight` is the only line height on the element and no
 *  CSS order decides between two. */
export const TITLE_LABEL = `text-body-lg md:text-prose font-medium text-app-text ${TITLE_WRAP}`;
