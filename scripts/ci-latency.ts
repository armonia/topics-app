// Measures how long a pull request waits for the CI verdict, from the creation
// of the run to the last job that decides it. Exits non-zero when p50 or p90
// overshoot. Run by hand: `bun run scripts/ci-latency.ts [--runs 20]`.
// Reads the public GitHub API; set GH_TOKEN to lift the anonymous rate limit.

const REPO = process.env.CI_LATENCY_REPO ?? "armonia/topics-app";
const P50_LIMIT_MIN = 15;
const P90_LIMIT_MIN = 25;

// Jobs that never decide the verdict: giving runners back, the living doc and
// the main-only growth job. A skipped or cancelled job decides nothing either.
const NON_VERDICT = /give back|living-doc|^growth$|placement \/ delete/i;

interface Job {
  name: string;
  conclusion: string | null;
  completed_at: string | null;
}
interface Run {
  id: number;
  created_at: string;
  conclusion: string | null;
  run_attempt: number;
  head_branch: string | null;
}

const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/${path}`, { headers });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function verdictMinutes(run: Run, jobs: Job[]): number | null {
  const verdictJobs = jobs.filter(
    (j) =>
      j.completed_at &&
      j.conclusion !== "skipped" &&
      j.conclusion !== "cancelled" &&
      !NON_VERDICT.test(j.name),
  );
  if (verdictJobs.length === 0) return null;
  const end = Math.max(...verdictJobs.map((j) => Date.parse(j.completed_at as string)));
  return (end - Date.parse(run.created_at)) / 60000;
}

async function main() {
  const idx = process.argv.indexOf("--runs");
  const want = idx > 0 ? Number(process.argv[idx + 1]) : 20;
  const list = await api<{ workflow_runs: Run[] }>(
    "actions/workflows/ci.yml/runs?event=pull_request&status=completed&per_page=60",
  );
  // A cancelled run was superseded by a push: it never produced a verdict.
  // The board's integration lots run the whole tier on purpose, before a land: they are not a push verdict.
  const runs = list.workflow_runs
    .filter((r) => r.conclusion !== "cancelled" && r.run_attempt === 1 && !r.head_branch?.startsWith("topics/integrazione-"))
    .slice(0, want);
  const minutes: number[] = [];
  for (const run of runs) {
    const { jobs } = await api<{ jobs: Job[] }>(`actions/runs/${run.id}/jobs?per_page=100`);
    const m = verdictMinutes(run, jobs);
    if (m !== null) {
      minutes.push(m);
      console.log(`${run.id}  ${run.created_at}  ${m.toFixed(1)} min  ${run.conclusion}`);
    }
  }
  const sorted = [...minutes].sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p90 = percentile(sorted, 90);
  console.log(`runs=${sorted.length} p50=${p50.toFixed(1)} (limit ${P50_LIMIT_MIN}) p90=${p90.toFixed(1)} (limit ${P90_LIMIT_MIN})`);
  if (sorted.length === 0 || p50 > P50_LIMIT_MIN || p90 > P90_LIMIT_MIN) process.exit(1);
}

if (import.meta.main) await main();
