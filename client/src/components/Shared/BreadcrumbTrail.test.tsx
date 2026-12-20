/**
 * Nested views share ONE breadcrumb: the file path above the editor and the
 * levels before a cell's title draw the same segments and the same separator.
 * @covers LAYOUT-USAB-03
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { BreadcrumbTrail } from './BreadcrumbTrail';
import { BreadcrumbNav } from '../Editor/BreadcrumbNav';

const count = (html: string, needle: string) => html.split(needle).length - 1;
const SEPARATOR = 'data-testid="breadcrumb-separator"';

describe('BreadcrumbTrail', () => {
  test('one segment per level, every one but the last opens its level', () => {
    let opened = '';
    const html = renderToStaticMarkup(
      <BreadcrumbTrail items={[
        { key: 'parent', label: 'Rifinitura usabilità chat e sidebar', onSelect: () => { opened = 'parent'; } },
        { key: 'child', label: 'Testata del turno' },
      ]} />,
    );
    expect(html).toContain('<button type="button" data-testid="breadcrumb-segment"');
    expect(html).toContain('>Rifinitura usabilità chat e sidebar</button>');
    expect(html).toContain('<span data-testid="breadcrumb-segment" class="text-mini transition-colors min-w-0 truncate text-app-text-secondary">Testata del turno</span>');
    expect(count(html, SEPARATOR)).toBe(1);
    expect(opened).toBe('');
  });

  test('a trail leading into a title ends on a separator and its segment is not the current level', () => {
    const html = renderToStaticMarkup(<BreadcrumbTrail items={[{ key: 'folder', label: 'notte', title: 'notte' }]} trailingSeparator testId="title-breadcrumb" />);
    expect(html).toContain('data-testid="title-breadcrumb"');
    expect(count(html, SEPARATOR)).toBe(1);
    expect(html).toContain('text-app-text-muted">notte</span>');
  });

  test('the file explorer breadcrumb draws the same type size and the same chevron as the trail', () => {
    const nav = renderToStaticMarkup(<BreadcrumbNav filePath="/repo/client/src/components/Board.tsx" projectPath="/repo" openFile={() => {}} />);
    const trail = renderToStaticMarkup(<BreadcrumbTrail items={[{ key: 'a', label: 'a', onSelect: () => {} }, { key: 'b', label: 'b' }]} />);
    for (const html of [nav, trail]) {
      expect(html).toContain('text-mini');
      expect(html).toContain('text-app-text-faint mx-0.5 flex-shrink-0');
      expect(html).toContain('width="10"');
    }
    expect(count(nav, 'class="text-mini ')).toBe(4);
  });
});
