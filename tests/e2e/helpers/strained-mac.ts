/** A day of samples, one every 15 min, ending on `last`. */
function series(base: number, swing: number, last: number): Array<{ t: number; v: number }> {
  const end = Math.floor(Date.now() / 1000);
  return Array.from({ length: 96 }, (_, i) => ({
    t: end - (95 - i) * 900,
    v: i === 95 ? last : Math.max(0, Math.min(100, Math.round(base + swing * Math.sin(i / 7)))),
  }));
}

/**
 * Readings for a Mac under strain, to photograph the threshold colours: CPU, RAM and disk
 * past 85% (red), pressure, swap and GPU between 70% and 85% (amber). Hand it to `answersOverride`.
 */
export function strainedMacAnswers(now = Date.now()): Record<string, unknown> {
  return {
    machines: [{
      id: "local", name: "Mac", local: true, state: "carico", level: 1, caption: "12 core · ultime 24 h", lines: [],
      metrics: [
        { key: "cpu", name: "CPU", pct: 91, note: "10,9 di 12 core", history: series(70, 20, 91) },
        { key: "mem", name: "Memoria", pct: 74, history: series(70, 5, 74) },
        { key: "swap", name: "Swap", pct: 72, note: "memoria scaricata su disco", history: [] },
        { key: "gpu", name: "GPU", pct: 76, history: series(60, 15, 76) },
        { key: "disk", name: "Disco", pct: 92, note: "40 GB liberi", history: series(92, 0, 92) },
      ],
    }],
    mac: { at: now, cores: 12, strained: false, swapUsedGB: 5.8, swapTotalGB: 8, swapSustained: false, effort: { parts: [{ key: "cpu", pct: 91 }, { key: "mem", pct: 74 }] }, mem: { totalGB: 32, usedGB: 28 }, hogs: [], trees: [] },
  };
}
