/**
 * THE USER BAR'S SENTENCES: each figure names its subject, the Mac mark names
 * the axis that set it, the frame rate colours by its worst recent sample.
 *
 * @covers STATUSLINE-04
 */
import { describe, expect, test } from 'bun:test';
import type { SystemLoad } from '../../state/systemLoad';
import { cpuFigure, fpsFigure, fpsTone, macFigure, memoryFigure, FPS_SPARK_SAMPLES } from './loadFigures';

// The key and its variables, so the test reads what was asked, not a catalogue.
const tr = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}(${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(',')})` : key;

const load = (over: Partial<SystemLoad> = {}): SystemLoad => ({
  livello: 0.72, misurato: true, totalMB: 1945, totalCpu: 12.4, fps: 60, partial: false,
  machineCpuPct: 40, machineMemPct: 72, ...over,
});

describe('memory and CPU say they are Topics', () => {
  test('memory: the short text and the sentence carry the same value', () => {
    expect(memoryFigure(load(), tr)).toEqual({ text: '1.9 GB', label: 'userBar.memory(value=1.9 GB)' });
  });
  test('a partial reading keeps its «~» on the card and says why in the sentence', () => {
    expect(memoryFigure(load({ partial: true }), tr)).toEqual({ text: '~1.9 GB', label: 'userBar.memoryPartial(value=1.9 GB)' });
  });
  test('CPU is rounded once, the same digits in both', () => {
    expect(cpuFigure(load(), tr)).toEqual({ text: '12%', label: 'userBar.cpu(value=12%)' });
  });
  test('nothing measured is no figure, never a zero', () => {
    expect(memoryFigure(load({ totalMB: null }), tr)).toBeNull();
    expect(cpuFigure(load({ totalCpu: null }), tr)).toBeNull();
    expect(memoryFigure(null, tr)).toBeNull();
  });
});

describe('the frame rate', () => {
  test('thresholds: 50 and up is fine, under 50 amber, under 30 lagging', () => {
    expect(fpsTone(60)).toBe('ok');
    expect(fpsTone(50)).toBe('ok');
    expect(fpsTone(49)).toBe('slow');
    expect(fpsTone(30)).toBe('slow');
    expect(fpsTone(29)).toBe('lagging');
  });
  test('no sample yet is no figure', () => {
    expect(fpsFigure([], tr)).toBeNull();
  });
  test('the tone follows the worst recent sample, the text the last one', () => {
    const f = fpsFigure([{ t: 0, fps: 60 }, { t: 4_400, fps: 24 }, { t: 8_800, fps: 59 }], tr)!;
    expect(f.text).toBe('59');
    expect(f.min).toBe(24);
    expect(f.tone).toBe('lagging');
    expect(f.label).toBe('userBar.fps(fps=59,min=24,span=userBar.spanSeconds(n=9))');
  });
  test('the window is the last samples the sparkline draws, spoken in minutes past 90 s', () => {
    const history = Array.from({ length: 40 }, (_, i) => ({ t: i * 4_400, fps: i === 0 ? 10 : 60 }));
    const f = fpsFigure(history, tr)!;
    expect(f.samples).toHaveLength(FPS_SPARK_SAMPLES);
    // The 10 fps sample is older than the window: it no longer colours the chip.
    expect(f.tone).toBe('ok');
    expect(f.label).toContain('span=userBar.spanMinutes(n=2)');
  });
  test('a single sample says the rate alone, no minimum over nothing', () => {
    expect(fpsFigure([{ t: 0, fps: 58 }], tr)!.label).toBe('userBar.fpsNow(fps=58)');
  });
});

describe('the Mac mark', () => {
  test('names the axis that set the number, and the scale', () => {
    const m = macFigure(load(), tr, null);
    expect(m.tone).toBe('busy');
    expect(m.axis).toBe('ram');
    expect(m.label).toBe('userBar.mac.busy(pct=72%,axis=userBar.mac.axisRam)\nuserBar.mac.scale');
  });
  test('CPU wins when it is the larger share', () => {
    expect(macFigure(load({ livello: 0.9, machineCpuPct: 90, machineMemPct: 50 }), tr, null).axis).toBe('cpu');
  });
  test('unmeasured says so, with no scale and no axis', () => {
    const m = macFigure(load({ misurato: false, machineCpuPct: null, machineMemPct: null }), tr, null);
    expect(m.tone).toBe('unknown');
    expect(m.axis).toBeNull();
    expect(m.label).toBe('userBar.mac.unknown');
  });
  test('an alarm is spelled out first', () => {
    const m = macFigure(load(), tr, 'offline!');
    expect(m.label.split('\n')[0]).toBe('offline!');
  });
});
