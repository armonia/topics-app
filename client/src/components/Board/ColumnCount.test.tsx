/**
 * A column filtered by «For you» says how many cards it shows of how many it
 * has, and its tooltip names the filter.
 * @covers LAYOUT-USAB-11
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ColumnCount } from './ColumnCount';

describe('ColumnCount', () => {
  test('the For you filter hiding the four todo cards reads «0 di 4» and names the filter', () => {
    const html = renderToStaticMarkup(<ColumnCount testId="kanban-column-count-todo" shown={0} total={4} filterName="Per te" />);
    expect(html).toContain('>0 di 4</span>');
    expect(html).toContain('title="Filtro «Per te» attivo: 0 card mostrate su 4 della colonna"');
    expect(html).toContain('data-filtered="true"');
  });

  test('without a filter the count stays the bare number, with no tooltip', () => {
    const html = renderToStaticMarkup(<ColumnCount testId="kanban-column-count-todo" shown={4} />);
    expect(html).toContain('>4</span>');
    expect(html).not.toContain('title=');
  });

  test('a filter that hides nothing in this column keeps the bare number', () => {
    const html = renderToStaticMarkup(<ColumnCount testId="kanban-column-count-review" shown={2} total={2} filterName="Per te" />);
    expect(html).toContain('>2</span>');
    expect(html).not.toContain('data-filtered');
  });
});
