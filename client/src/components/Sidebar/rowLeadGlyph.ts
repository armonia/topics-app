/**
 * THE LEADING GLYPH BOX IS DRAWN ONLY WHEN THERE IS A GLYPH TO DRAW.
 *
 * Reported on 03/09 (card 058ea722), with a screenshot: the name of a project
 * row starts far from its accordion, and the air in between is an EMPTY box.
 * It was the 18px slot kept on every project row so that a project without a
 * favicon started its name at the same x as one with a favicon. The owner's
 * rule is the opposite: the name sits at the minimum distance, and it moves
 * right only when there IS an icon to make room for.
 *
 * The chat row had already crossed that line on 29/08 (see the note on
 * `TopicItem.tsx`); this is the same decision for the project row, and for a
 * pinned tile in row form, whose placeholder was the last empty box left.
 *
 * `probing` holds no place either (23/12: the first frame is the final one).
 * It is the first encounter with a project on this device, most projects ship
 * no icon, and holding the box moved every one of those names 26px to the left
 * when the answer came. Now only a project that has an icon moves, once: from
 * then on the device knows, and the first frame draws the box.
 */
export type ProjectIconStatus = 'probing' | 'has' | 'none';

/** Whether a project row draws, and therefore reserves, its leading glyph box. */
export function projectGlyphSlotShown(status: ProjectIconStatus): boolean {
  return status === 'has';
}
