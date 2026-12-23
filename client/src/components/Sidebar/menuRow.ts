/**
 * THE SHAPE OF A ROW in the menus of the chrome, in one place.
 *
 * The commands of the column, the sections of the profile menu and the system
 * rows are three files and one list: the user reads them stacked, in a single
 * popover, so a padding written three times is three lists that drift apart at
 * the first tidy-up. The two sizes are the finger and the mouse, and the
 * predicate is passed in rather than measured here - a `md:` breakpoint inside
 * a row would be a second mechanism deciding what the host already decided.
 *
 * `lines`: a row of several lines keeps its glyph on the first one. `still`: a
 * row that opens nothing does not answer the pointer.
 */
export function menuRowClass(isMobile: boolean, { lines = false, still = false }: { lines?: boolean; still?: boolean } = {}): string {
  return `w-full flex ${lines ? 'items-start' : 'items-center'} gap-2.5 px-3 text-app-text ${still ? '' : 'hover:bg-app-hover '}transition-colors `
    + (isMobile ? 'py-3 min-h-11 text-body-lg' : 'py-1.5 text-compact coarse:py-3 coarse:text-body-lg');
}
