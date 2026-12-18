/**
 * Whole-app footprint job with range thresholds.
 *
 * `bun run scripts/bench/footprint-bounds.ts` measures the running app (the
 * `scripts/mem-report.ts --json` totals plus the project count from the
 * server), reads the two committed measurements that cannot be taken in a
 * minute (200 native sessions, per-project slope), writes
 * `bench/results/app-footprint.json` and exits 1 when any figure leaves the
 * interval the READMEs quote. The intervals live in
 * `bench/footprint-bounds.json`, so the claim and the gate share one source.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Bound {
  min: number;
  max: number;
  unit: string;
}
export type Bounds = Record<string, Bound>;
export interface Check {
  key: string;
  value: number | null;
  bound: Bound;
  ok: boolean;
}

/** A missing value is red: a job that cannot read a figure must not pass. */
export function checkBounds(values: Record<string, number | null | undefined>, bounds: Bounds): Check[] {
  return Object.entries(bounds).map(([key, bound]) => {
    const raw = values[key];
    const value = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    return { key, value, bound, ok: value !== null && value >= bound.min && value <= bound.max };
  });
}

interface NativeRun {
  n: number;
  wallSeconds: number;
  serverFootprintMB: { dopo: number };
}

/** Pulls the 200-session run and the slope out of the committed results. */
export function committedValues(root: string): Record<string, number | null> {
  const native = JSON.parse(readFileSync(join(root, "bench/results/native-concurrency.json"), "utf8"));
  const run = (native.centouno_e_duecento?.runs as NativeRun[] | undefined)?.find((r) => r.n === 200);
  const slope = JSON.parse(readFileSync(join(root, "bench/results/project-slope.json"), "utf8"));
  return {
    sessions200ServerMB: run?.serverFootprintMB.dopo ?? null,
    sessions200WallSeconds: run?.wallSeconds ?? null,
    perProjectMB: (slope.toMB - slope.fromMB) / slope.topicsAdded,
  };
}

async function liveValues(): Promise<Record<string, number | null>> {
  const proc = Bun.spawnSync(["bun", "run", "scripts/mem-report.ts", "--json"]);
  const report = JSON.parse(proc.stdout.toString());
  const base = process.env.TOPICS_BASE_URL ?? "https://127.0.0.1:3333";
  let projects: number | null = null;
  try {
    const res = await fetch(`${base}/api/projects`, { tls: { rejectUnauthorized: false } } as RequestInit);
    projects = ((await res.json()) as { projects: unknown[] }).projects.length;
  } catch {
    projects = null;
  }
  return { appFootprintMB: (report.device?.totalMB ?? 0) + (report.server?.totalMB ?? 0), projects };
}

if (import.meta.main) {
  const root = process.cwd();
  const bounds = JSON.parse(readFileSync(join(root, "bench/footprint-bounds.json"), "utf8")) as Bounds;
  const values = { ...(await liveValues()), ...committedValues(root) };
  const checks = checkBounds(values, bounds);
  writeFileSync(
    join(root, "bench/results/app-footprint.json"),
    JSON.stringify({ measured_at: new Date().toISOString(), checks }, null, 2) + "\n",
  );
  for (const c of checks) console.log(`${c.ok ? "ok " : "RED"} ${c.key}: ${c.value} (${c.bound.min}-${c.bound.max} ${c.bound.unit})`);
  process.exit(checks.every((c) => c.ok) ? 0 : 1);
}
