/**
 * The live weight of a card on its row, and the sum in the "In progress" header.
 * @covers KANBAN-161
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CardLiveWeightView, LiveWeightTotalView } from './LiveWeight';
import { fmtBps, fmtGB, fmtPct, liveWeightLine } from './liveWeightFormat';
import type { CardLiveWeightRow, LiveWeightsReading } from '../../../../shared/board';

const ROW: CardLiveWeightRow = {
  taskId: 't1', memGB: 0.41, peakMemGB: 1.62, cpuPct: 12.4, diskReadBps: 2_400_000, diskWriteBps: 800,
  netBps: null, processCount: 3, at: 0,
};

describe('live weight formatting', () => {
  test('memory with two digits under 10 GB, a quiet CPU keeps a decimal', () => {
    expect(fmtGB(0.41, 'it-IT')).toBe('0,41 GB');
    expect(fmtGB(12.3, 'en-US')).toBe('12 GB');
    expect(fmtPct(0.42, 'en-US')).toBe('0.4%');
    expect(fmtPct(12.4, 'en-US')).toBe('12%');
    expect(fmtBps(2_400_000, 'en-US')).toBe('2.4 MB/s');
    expect(fmtBps(800, 'en-US')).toBe('1 kB/s');
  });

  test('a CPU never measured is left out of the line, never drawn as 0%', () => {
    expect(liveWeightLine({ memGB: 0.05, cpuPct: null }, 'en-US')).toBe('0.05 GB');
    expect(liveWeightLine({ memGB: 0.05, cpuPct: 3 }, 'en-US')).toBe('0.05 GB · 3%');
  });
});

describe('the chip on the row', () => {
  test('draws memory and CPU, and puts peak, disk and the unmeasured network in the tooltip', () => {
    const html = renderToStaticMarkup(<CardLiveWeightView row={ROW} />);
    expect(html).toContain('data-testid="card-live-weight"');
    expect(html).toContain('0,41 GB · 12%');
    expect(html).toContain('1,62 GB');
    expect(html).toContain('2,4 MB/s');
  });

  test('a card the server has not read draws nothing', () => {
    expect(renderToStaticMarkup(<CardLiveWeightView row={null} />)).toBe('');
  });

  test('a card sharing its folder says its figure is approximate', () => {
    expect(renderToStaticMarkup(<CardLiveWeightView row={{ ...ROW, ambiguous: true }} />)).toContain('≈ 0,41 GB');
  });
});

describe('the sum in the header', () => {
  const reading: LiveWeightsReading = {
    cards: [ROW, { ...ROW, taskId: 't2', memGB: 0.9, cpuPct: 20 }],
    totals: { cards: 2, memGB: 1.31, cpuPct: 32.4, diskReadBps: 2_400_000, diskWriteBps: 1600 },
    cost: { samples: 30, busyMs: 12, spanMs: 290_000, percentOfOneCore: 0.0041, maxSampleMs: 0.9 },
  };

  test('draws the sum and declares the cost of measuring it', () => {
    const html = renderToStaticMarkup(<LiveWeightTotalView reading={reading} />);
    expect(html).toContain('data-testid="live-weight-total"');
    expect(html).toContain('>1,31 GB<');
    expect(html).toContain('CPU 32%');
    expect(html).toContain('0,004');
  });

  test('no card in flight, no badge', () => {
    expect(renderToStaticMarkup(<LiveWeightTotalView reading={{ ...reading, cards: [], totals: { ...reading.totals, cards: 0 } }} />)).toBe('');
  });
});
