/**
 * At 375 the board's filters are whole: the filters slot is as wide as the
 * bar's visible width, the filter row wraps inside it, and the project chip
 * keeps its whole label on the next line instead of shrinking to «Proge…».
 *
 * Read from the classes the toolbar, `InlineFilters` and `ProjectFilterPicker`
 * wear: the filter components read stores with no server snapshot, so they do
 * not render without a DOM, and the layout itself is the browser's to measure.
 * @covers LAYOUT-USAB-12
 */
import { describe, expect, test } from 'bun:test';
import { FILTERS_ROW, PROJECT_FILTER_HOST, TOOLBAR_FILTERS_SLOT } from './boardGeometry';

const classes = (c: string) => c.split(/\s+/);

describe('board filters on a phone', () => {
  test('the filters slot is as wide as the bar on a phone, so the wrap happens inside the window', () => {
    expect(classes(TOOLBAR_FILTERS_SLOT)).toContain('max-sm:w-[calc(100cqw-1rem)]');
    expect(classes(TOOLBAR_FILTERS_SLOT)).toContain('max-sm:ml-0');
  });

  test('the filter row wraps on a phone instead of running past the edge, and stays one line on a desktop', () => {
    expect(classes(FILTERS_ROW)).toContain('max-sm:flex-wrap');
    expect(classes(FILTERS_ROW)).not.toContain('flex-wrap');
  });

  test('the project chip keeps its whole label: its block never goes under its content width on a phone', () => {
    expect(classes(PROJECT_FILTER_HOST)).toContain('max-sm:min-w-min');
    // On a desktop it still takes only the space left over.
    expect(classes(PROJECT_FILTER_HOST)).toEqual(expect.arrayContaining(['grow', 'basis-0', 'min-w-0']));
  });
});

describe('origin chips on a phone', () => {
  test('the row wraps and does not scroll sideways', async () => {
    const { ORIGIN_FILTERS_ROW } = await import('./boardGeometry');
    expect(classes(ORIGIN_FILTERS_ROW)).toContain('max-sm:flex-wrap');
    expect(classes(ORIGIN_FILTERS_ROW)).toContain('max-sm:overflow-x-visible');
  });
});
