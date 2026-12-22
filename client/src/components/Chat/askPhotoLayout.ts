/** What a question of either kind (blocking or pinned) says about its pictures. */
export interface PicturedQuestion {
  images?: string[];
  options: ReadonlyArray<{ label: string; image?: string }>;
}

/*
 * The person decides by LOOKING, so a picture is as large as its card allows:
 * alone it takes the whole width, two or more stand in a row 248px tall. In a
 * narrow card (a phone, a split pane) each takes the width, one under the
 * other. The card's own width decides, not the window's: hence the container.
 */
const PHOTO_ALONE = 'block w-full min-h-32 max-h-[50dvh] object-contain bg-app-hover';
const PHOTO_IN_ROW = `${PHOTO_ALONE} @md:h-62 @md:w-auto @md:min-w-40 @md:max-w-2xl`;

export const photoClass = (alone: boolean) => (alone ? PHOTO_ALONE : PHOTO_IN_ROW);

/** The row itself, inside an `@container`: it scrolls sideways rather than shrinking the pictures. */
export const PHOTO_ROW = 'flex flex-col gap-2 @md:flex-row @md:overflow-x-auto';

/** Every option picture stands in a row when there are at least two of them. */
export const optionsInRow = (q: PicturedQuestion) => q.options.filter((o) => o.image).length > 1;
