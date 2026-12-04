/**
 * The CURRENT checks of a card's pull request, read from GitHub at the moment of
 * a land or an approval. The verdict stored on the card describes the commit it
 * was measured on; a PR that went green after a merge of main (or red after a
 * push) must be judged by what it shows now, not by a stale row.
 */
import { spawnCapped } from "./ci-evidence";

export type PrChecksNow =
  | { kind: "green"; head: string | null }
  | { kind: "red"; head: string | null; name: string }
  /** No PR, GitHub unreachable, checks still running or cancelled: nothing newer to trust. */
  | { kind: "unknown" };

type Rollup = { name?: string; context?: string; status?: string; conclusion?: string; state?: string };

const RED = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "ERROR"]);
const OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** Pure verdict of a `statusCheckRollup`: any red names itself, all done and ok is green, the rest is unknown. */
export function judgeRollup(rollup: readonly Rollup[]): { kind: "green" | "unknown" } | { kind: "red"; name: string } {
  if (!rollup.length) return { kind: "unknown" };
  const red = rollup.find((c) => RED.has((c.conclusion ?? c.state ?? "").toUpperCase()));
  if (red) return { kind: "red", name: red.name ?? red.context ?? "check" };
  const allOk = rollup.every((c) => {
    const verdict = (c.conclusion ?? c.state ?? "").toUpperCase();
    return (c.status ? c.status === "COMPLETED" : true) && OK.has(verdict);
  });
  return { kind: allOk ? "green" : "unknown" };
}

export type RunGh = (argv: string[], cwd: string) => Promise<{ code: number; out: string }>;

const realGh: RunGh = async (argv, cwd) => {
  const r = await spawnCapped(argv, cwd);
  return { code: r.code, out: r.out };
};

/** Reads the PR of `branch` with `gh pr view`; every failure to read answers `unknown`, never a verdict. */
export async function readPrChecksNow(cwd: string, branch: string, run: RunGh = realGh): Promise<PrChecksNow> {
  try {
    const got = await run(["gh", "pr", "view", branch, "--json", "headRefOid,statusCheckRollup"], cwd);
    if (got.code !== 0) return { kind: "unknown" };
    const parsed = JSON.parse(got.out) as { headRefOid?: string; statusCheckRollup?: Rollup[] | null };
    const verdict = judgeRollup(parsed.statusCheckRollup ?? []);
    const head = parsed.headRefOid ?? null;
    return verdict.kind === "red" ? { kind: "red", head, name: verdict.name } : verdict.kind === "green" ? { kind: "green", head } : { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}
