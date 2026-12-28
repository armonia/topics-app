/**
 * The Mac's load on the phone is said in words beside its dot, never by the dot alone.
 *
 * @covers MOBILE-CHROME-07
 */
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { publishLoad } from '../../state/systemLoad';
import { MacLoadLine } from './MacLoadLine';

const at = (pct: number) => publishLoad({ livello: pct / 100, misurato: true, totalMB: 1, totalCpu: 1, fps: 60, partial: false, machineCpuPct: pct, machineMemPct: 20 });

test('before the first sample it says it cannot tell, and draws no green', () => {
  const html = renderToStaticMarkup(<MacLoadLine />);
  expect(html).toContain('data-tone="unknown"');
  expect(html).toContain('ring-1 ring-inset');
});

test('the figure and the word go with the tone', () => {
  for (const [pct, tone, word] of [[30, 'ok', 'tranquillo'], [70, 'busy', 'occupato'], [95, 'critical', 'al limite']] as const) {
    at(pct);
    const html = renderToStaticMarkup(<MacLoadLine />);
    expect(html).toContain(`data-tone="${tone}"`);
    expect(html).toContain(`${pct}%`);
    expect(html).toContain(word);
  }
});
