/**
 * The live weight as the board writes it: the row's chip and the gauge's sum.
 *
 * @covers MACHINE-44
 * @covers MACHINE-38
 */
import { describe, it, expect } from 'bun:test';
import { fmtCostPct, fmtMem, fmtRate, liveWeightLabel, liveWeightTotal } from './liveWeight';
import { readLiveWeights } from '../../state/cardLiveWeights';
import type { CardLiveWeight } from '../../../../shared/card-live-weight';

const card = (taskId: string, memMB: number, cpuPct: number | null): CardLiveWeight => ({
  taskId, memMB, peakMB: memMB + 100, cpuPct, peakCpuPct: cpuPct, diskBytesPerSec: null, peakDiskBytesPerSec: null, samples: 3, at: 1,
});

describe('live weight on the board', () => {
  it('writes memory in the unit that reads at a glance, and the CPU only when measured', () => {
    expect(fmtMem(420)).toBe('420 MB');
    expect(fmtMem(1536)).toBe('1.5 GB');
    expect(liveWeightLabel(card('a', 587, 2.34))).toBe('587 MB · 2.3% CPU');
    expect(liveWeightLabel(card('a', 587, null))).toBe('587 MB');
    expect(liveWeightLabel({ ...card('a', 142, null), peakMB: 310 })).toBe('142 MB');
  });

  it('one base for the unit: 1000 MB is still MB, 1024 MB is 1.0 GB', () => {
    expect(fmtMem(1000)).toBe('1000 MB');
    expect(fmtMem(1024)).toBe('1.0 GB');
  });

  it('counts the pre-review check tree once: it is already inside the card weight', () => {
    const w = { ...card('a', 3500, null), peakMB: 3600, checkMB: 3000, checkPeakMB: 3200 };
    expect(liveWeightLabel(w)).toBe('3.4 GB');
    const t = liveWeightTotal({ cards: [w], cost: { samples: 1, cpuMsPerSample: 5, coreSharePct: 0.05, machinePct: 0.003 }, intervalMs: 10_000 });
    expect(t.memMB).toBe(3500);
    expect(t.peakMB).toBe(3600);
  });

  it('writes the disk rate, and nothing when unknown', () => {
    expect(fmtRate(null)).toBeNull();
    expect(fmtRate(2048)).toBe('2 KB/s');
    expect(fmtRate(3 * 1024 * 1024)).toBe('3.0 MB/s');
  });

  it('writes the sampling cost, never a misleading 0.00%', () => {
    expect(fmtCostPct(0.003)).toBe('< 0.01%');
    expect(fmtCostPct(0.123)).toBe('0.12%');
    expect(fmtCostPct(null)).toBe('-');
  });

  it('sums the cards in flight for the gauge', () => {
    const t = liveWeightTotal({ cards: [card('a', 500, 1), card('b', 300, null)], cost: { samples: 1, cpuMsPerSample: 5, coreSharePct: 0.05, machinePct: 0.003 }, intervalMs: 10_000 });
    expect(t).toEqual({ memMB: 800, peakMB: 1000, cpuPct: 1, cards: 2 });
  });

  it('drops a malformed answer and malformed rows', () => {
    expect(readLiveWeights(null)).toBeNull();
    expect(readLiveWeights({ cards: 'x' })).toBeNull();
    const a = readLiveWeights({ cards: [card('a', 1, 1), { taskId: 3 }], cost: { samples: 0 } });
    expect(a?.cards.map((c) => c.taskId)).toEqual(['a']);
    expect(a?.intervalMs).toBe(10_000);
  });
});
