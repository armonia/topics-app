/**
 * WHICH JS FUNCTION HELD THE LOOP, named at the instant it came back.
 *
 * A `[LAG]` line says the loop stopped and how much CPU it burned, not where.
 * A native `sample` of the live server (14/12/2026) showed the stall was JS
 * (about 2.7 s of 3.3 s busy over 20 s), but JIT frames are anonymous there,
 * and `[DB-SLOW]` never fired: no single statement crossed 250 ms. JSC's own
 * sampling profiler (`bun:jsc`) names the frames. It hands back, and forgets,
 * what it collected since the last read, so the lag sampler drains it every
 * tick: a quiet tick throws the traces away, a stalled one summarizes them.
 *
 * COST (measured on the Hetzner node, 14/12/2026): +9% on a tight JS loop,
 * and about 250 ms of CPU every 10 s at rest against 17 ms without it,
 * because JSC samples every millisecond even while the loop sleeps: about
 * 2.5% of a core, always. So it is OFF by default: turn it on with
 * `TOPICS_LAG_PROFILE=1` while hunting a stall. Residual risk: very deep
 * stacks make each trace's frames grow without a cap (bun #48102).
 */

export interface StallFrame { name?: string; sourceURL?: string; line?: number }
export interface StallTrace { frames: StallFrame[] }

const UNKNOWN_LINE = 4294967295;

function frameLabel(f: StallFrame, root: string): string {
  const name = f.name || "(anonymous)";
  if (!f.sourceURL) return name;
  let file = f.sourceURL;
  if (root && file.startsWith(root)) file = file.slice(root.length).replace(/^\/+/, "");
  const line = f.line && f.line !== UNKNOWN_LINE ? `:${f.line}` : "";
  return `${name}@${file}${line}`;
}

function top(counts: Map<string, number>, total: number, n: number): string {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([label, c]) => `${label} ${Math.round((c * 100) / total)}%`)
    .join(", ");
}

/**
 * The stall in one line: where the samples were (self, the top frame) and which
 * functions they were under (inclusive, counted once per sample). Inclusive is
 * what names a phase: `reconcile` at 80% even when its time is spread thin.
 */
export function stallProfileLine(traces: readonly StallTrace[], opts: { root?: string; topN?: number } = {}): string | null {
  const withFrames = traces.filter((t) => t.frames.length > 0);
  if (withFrames.length === 0) return null;
  const root = opts.root ?? process.cwd();
  const n = opts.topN ?? 6;
  const self = new Map<string, number>();
  const inclusive = new Map<string, number>();
  for (const t of withFrames) {
    const head = frameLabel(t.frames[0]!, root);
    self.set(head, (self.get(head) ?? 0) + 1);
    const seen = new Set<string>();
    for (const f of t.frames) {
      const label = frameLabel(f, root);
      if (seen.has(label)) continue;
      seen.add(label);
      inclusive.set(label, (inclusive.get(label) ?? 0) + 1);
    }
  }
  const total = withFrames.length;
  return `[LAG-PROFILE] samples=${total} self: ${top(self, total, n)} | under: ${top(inclusive, total, n)}`;
}

/** Drains JSC's sampling profiler, or `null` when it is off or missing. */
export function startStallProfiler(env: Record<string, string | undefined> = process.env): (() => StallTrace[]) | null {
  if (env.TOPICS_LAG_PROFILE !== "1") return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:jsc inside the try: a runtime without it runs with no profile instead of failing the boot
    const profiler = require("bun:jsc") as { startSamplingProfiler?: () => void; samplingProfilerStackTraces?: () => unknown };
    if (!profiler.startSamplingProfiler || !profiler.samplingProfilerStackTraces) return null;
    profiler.startSamplingProfiler();
    const read = profiler.samplingProfilerStackTraces;
    return () => {
      try {
        const out = read() as { traces?: StallTrace[] } | undefined;
        return Array.isArray(out?.traces) ? out!.traces : [];
      } catch { return []; }
    };
  } catch {
    return null;
  }
}
