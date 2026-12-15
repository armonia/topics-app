/**
 * Where did long test and build runs execute? Pure summary over run records.
 * Records come from any JSONL log (one object per line); nothing here knows
 * which machines exist: the machine name is whatever the log says.
 */
export interface RunRecord {
  machine: string;
  /** Epoch milliseconds when the run started. */
  startedAt: number;
  seconds: number;
}

export interface PlacementRow {
  machine: string;
  runs: number;
  totalSeconds: number;
}

/** Parse JSONL text, skipping malformed lines and records with a wrong shape. */
export function parseRunLog(text: string): RunRecord[] {
  const out: RunRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<RunRecord>;
      if (typeof r.machine === "string" && typeof r.startedAt === "number" && typeof r.seconds === "number") {
        out.push({ machine: r.machine, startedAt: r.startedAt, seconds: r.seconds });
      }
    } catch {
      // A torn last line is normal on an append-only log.
    }
  }
  return out;
}

/** Runs in the last `hours` hours longer than `minSeconds`, grouped by machine, busiest first. */
export function summarizePlacement(
  records: RunRecord[],
  now: number,
  hours = 48,
  minSeconds = 20,
): PlacementRow[] {
  const since = now - hours * 3600_000;
  const byMachine = new Map<string, PlacementRow>();
  for (const r of records) {
    if (r.startedAt < since || r.seconds <= minSeconds) continue;
    const row = byMachine.get(r.machine) ?? { machine: r.machine, runs: 0, totalSeconds: 0 };
    row.runs += 1;
    row.totalSeconds += r.seconds;
    byMachine.set(r.machine, row);
  }
  return [...byMachine.values()].sort((a, b) => b.totalSeconds - a.totalSeconds);
}

/**
 * Timestamped text logs (`YYYY-MM-DD HH:MM:SS ...`, local time): count the lines of the last
 * `hours` hours that match `pattern`, grouped by its first capture group (or one "all" bucket).
 * For sources that record a decision or a request but no duration.
 */
export function countLogLines(text: string, now: number, hours: number, pattern?: RegExp): Map<string, number> {
  const since = now - hours * 3600_000;
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    const stamp = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/.exec(line);
    if (!stamp) continue;
    const [, y, mo, d, h, mi, s] = stamp.map(Number);
    if (new Date(y as number, (mo as number) - 1, d, h, mi, s).getTime() < since) continue;
    const m = pattern ? pattern.exec(line) : [line];
    if (!m) continue;
    const key = pattern ? (m[1] ?? "all") : "all";
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  return out;
}
