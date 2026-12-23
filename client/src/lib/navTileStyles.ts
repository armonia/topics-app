/**
 * The sidebar's nav row (Automazioni, Agenti, Board): the classes of its tiles,
 * beside the row and card grammar of `selectionStyles.ts`.
 */

/**
 * THE NAV ROW: Automazioni, Agenti and Board side by side on ONE line (card
 * 0b363072, 11/12: "three equal targets, at least 44px, gap 6px, icon plus a
 * short label, never wrapping at 402"). The row keeps a card's inset and step;
 * each tile is the phone bottom bar's shape, glyph over label, so the label
 * fits a third of a 256px column without being cut. `@container`: below 210px of row a tile has
 * 52px, too few for «Automazioni», so the tiles go icon-only, named by `aria-label` and title (LAYOUT-01). */
export const NAV_ROW = '@container flex flex-shrink-0 gap-1.5 mx-1.5 my-[3px]';
// Glyph over name and nothing else, centred: a third line under one name left the other tiles half empty (card 76c69af7).
export const NAV_TILE = 'nav-tile flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 min-h-11 px-1 leading-none select-none';
// The desktop tile is a third of a 250px column: at the row's 13px «Automazioni» ran past both edges (card 76c69af7), so it drops to the small type.
export const NAV_TILE_LABEL = 'hidden @[210px]:block whitespace-nowrap text-body-lg md:text-mini font-medium leading-5';
// A tile's figures sit on the glyph's line, one pill shape, beside it and never over it. They follow the glyph in one
// group, what asks for you first, then what runs (a figure on each side did not read as one thing), at every width.
// Two figures shift the glyph (`--tile-shift`, index.css).
export const NAV_TILE_GLYPH = 'nav-tile-glyph relative flex';
export const NAV_TILE_FIGURES = 'absolute left-full -top-px ml-0.5 flex gap-0.5';
export const NAV_TILE_BADGE = 'nav-tile-badge';
export const NAV_TILE_SIDE = 'nav-tile-side order-1';
export const NAV_TILE_COUNT = 'inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-mini font-semibold leading-4 tabular-nums';
