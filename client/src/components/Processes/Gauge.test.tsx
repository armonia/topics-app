/**
 * @covers HUBBR-03
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Gauge } from './Gauge';

const history = [{ t: 0, v: 10 }, { t: 1, v: 90 }];

describe('Gauge threshold colour', () => {
  test('the history line turns red at 85% and amber at 70%', () => {
    const hot = renderToStaticMarkup(<Gauge label="CPU" value="90%" share={0.9} history={history} />);
    expect(hot).toContain('text-red-500');
    const warm = renderToStaticMarkup(<Gauge label="CPU" value="75%" share={0.75} history={history} />);
    expect(warm).toContain('text-amber-500');
    expect(warm).not.toContain('text-red-500');
  });

  test('a bar gauge (pressure, no history) is amber at 75% and red at 90%', () => {
    const warm = renderToStaticMarkup(<Gauge label="Pressure" value="75%" share={0.75} />);
    expect(warm).toContain('data-level="warm"');
    expect(warm).toContain('bg-amber-500');
    const hot = renderToStaticMarkup(<Gauge label="Pressure" value="90%" share={0.9} />);
    expect(hot).toContain('data-level="hot"');
    expect(hot).toContain('bg-red-500');
  });
});
