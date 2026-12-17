/**
 * THE HEAVY CHECKS HAVE A QUEUE OF THEIR OWN, AND IT RUNS OFF THIS MACHINE.
 *
 * Attilio, 17/12: «il test dovrebbe essere praticamente in una coda separata e
 * fra l'altro gestita off, a meno che il test sia leggerissimo». A card at rest
 * weighs tens of megabytes; its pre-review checks weigh gigabytes (22 rounds of
 * 24-26/10: p50 1.5, p95 4.3 GB). The admission can only guess when a burst
 * comes; a burst that never happens here needs no guess.
 *
 * WHAT IS LIGHT, MEASURED. A check is light when every one of its last runs
 * peaked under the LIGHT CEILING, and the ceiling is a measurement too: what a
 * card in flight weighs at rest right now (the median live weight of the cards
 * in flight, `card-live-weight.ts`). A check that holds no more than the agent
 * already holds cannot be the burst the floor guards against. A check never
 * measured is heavy: the first run of a new gate goes off the machine, and its
 * peak (reported by the runner) is what can bring it back.
 *
 * WHERE A HEAVY CHECK GOES. To the first off-machine runner that has a free
 * seat (a paired node, the CI). With runners declared and none free, the check
 * WAITS in this queue: it never falls back onto the Mac, which is the point.
 * With no runner declared at all, the machine has nowhere else to send it, and
 * it runs here as before (the same rule as a card with no free node, decision
 * 3 of `cloud-nodes`); the log says so.
 */
import type { CheckRun, ReviewCheck } from "../../shared/board";
import type { RunOneOpts } from "./review-checks";

/** One command run somewhere else. It returns the row and, when it can say it, the peak memory it reached. */
export interface RemoteCheckRunner {
  id: string;
  /** A free seat right now. */
  available(): boolean;
  run(check: ReviewCheck, opts: { cwd: string; commit?: string | null; timeoutMs: number; signal?: AbortSignal; taskId?: string }): Promise<CheckRun & { peakGB?: number }>;
}

export type LocalCheckExec = (check: ReviewCheck, opts: RunOneOpts) => Promise<CheckRun>;

/** How many runs of one check vote on its weight: a gate changes, an old peak should not hold it forever. */
export const CHECK_WEIGHT_KEPT = 5;

/** What each check weighed on its last runs, keyed by its command (the name is a label, the command is the work). */
export function createCheckWeightLedger() {
  const byCmd = new Map<string, number[]>();
  return {
    record(check: Pick<ReviewCheck, "cmd">, peakGB: number): void {
      if (!Number.isFinite(peakGB) || peakGB <= 0) return;
      const list = byCmd.get(check.cmd) ?? [];
      list.push(peakGB);
      if (list.length > CHECK_WEIGHT_KEPT) list.splice(0, list.length - CHECK_WEIGHT_KEPT);
      byCmd.set(check.cmd, list);
    },
    /** The highest of the kept peaks, or null for a check never measured. */
    heaviestGB(check: Pick<ReviewCheck, "cmd">): number | null {
      const list = byCmd.get(check.cmd);
      return list && list.length ? Math.max(...list) : null;
    },
  };
}

export type CheckWeightLedger = ReturnType<typeof createCheckWeightLedger>;

export type CheckLaneVerdict =
  | { lane: "local"; why: "light"; peakGB: number; ceilingGB: number }
  | { lane: "off"; why: "unmeasured" | "heavy" | "no-ceiling"; peakGB: number | null; ceilingGB: number | null };

export function createHeavyCheckLane(deps: {
  local: LocalCheckExec;
  remotes(): readonly RemoteCheckRunner[];
  ledger: CheckWeightLedger;
  /** The measured light ceiling in GB (a card at rest), or null while nothing is measured. */
  lightCeilingGB(): number | null;
  /** How long a heavy check waits before looking for a free runner again. */
  waitMs?: number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  log?(line: string): void;
}) {
  const waitMs = deps.waitMs ?? 5_000;
  const sleep = deps.sleep ?? ((ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  }));
  const log = deps.log ?? ((line: string) => console.log(`[heavy-checks] ${line}`));

  function classify(check: ReviewCheck): CheckLaneVerdict {
    const peakGB = deps.ledger.heaviestGB(check);
    let ceilingGB: number | null = null;
    try { ceilingGB = deps.lightCeilingGB(); } catch { ceilingGB = null; }
    if (peakGB == null) return { lane: "off", why: "unmeasured", peakGB, ceilingGB };
    if (ceilingGB == null || !Number.isFinite(ceilingGB) || ceilingGB <= 0) return { lane: "off", why: "no-ceiling", peakGB, ceilingGB };
    if (peakGB <= ceilingGB) return { lane: "local", why: "light", peakGB, ceilingGB };
    return { lane: "off", why: "heavy", peakGB, ceilingGB };
  }

  /** Runs here and records the command's own peak (its tree's highest reading). */
  async function runHere(check: ReviewCheck, opts: RunOneOpts): Promise<CheckRun> {
    let peakKB = 0;
    const run = await deps.local(check, { ...opts, onTreeKB: (kb) => { if (kb > peakKB) peakKB = kb; opts.onTreeKB?.(kb); } });
    if (peakKB > 0) deps.ledger.record(check, (peakKB * 1024) / 1e9);
    return run;
  }

  async function exec(check: ReviewCheck, opts: RunOneOpts): Promise<CheckRun> {
    const verdict = classify(check);
    if (verdict.lane === "local") return runHere(check, opts);
    const started = Date.now();
    let announced = false;
    for (;;) {
      const runners = (() => { try { return deps.remotes(); } catch { return []; } })();
      if (runners.length === 0) {
        // Nowhere else to send it: today's behaviour, said in the log and not in
        // the row, so a board with no runner reads exactly as before.
        log(`${check.name}: no off-machine runner declared, runs on this machine (${verdict.why})`);
        return runHere(check, opts);
      }
      const free = runners.find((r) => { try { return r.available(); } catch { return false; } });
      if (free) {
        log(`${check.name} → ${free.id} (${verdict.why}${verdict.peakGB != null ? `, peak ${verdict.peakGB.toFixed(2)} GB` : ""})`);
        const run = await free.run(check, { cwd: opts.cwd, commit: opts.commit, timeoutMs: opts.timeoutMs, signal: opts.signal, taskId: opts.taskId });
        if (run.peakGB != null) deps.ledger.record(check, run.peakGB);
        const { peakGB: _peak, ...row } = run;
        return { ...row, ranOn: free.id, queuedMs: (row.queuedMs ?? 0) + (Date.now() - started) };
      }
      if (opts.signal?.aborted) {
        return { name: check.name, cmd: check.cmd, ok: false, code: null, ms: Date.now() - started, timedOut: false, notMeasured: true, tail: `[heavy-checks] ${check.name}: stopped while waiting for an off-machine runner.` };
      }
      if (Date.now() - started >= opts.timeoutMs) {
        return { name: check.name, cmd: check.cmd, ok: false, code: null, ms: Date.now() - started, timedOut: true, notMeasured: true, transient: true, tail: `[heavy-checks] ${check.name}: no off-machine runner freed up within ${Math.round(opts.timeoutMs / 60_000)} min; not run here.` };
      }
      if (!announced) { log(`${check.name} waits for an off-machine runner (${runners.length} declared, none free)`); announced = true; }
      await sleep(waitMs, opts.signal);
    }
  }

  return { classify, exec };
}

/** The off-machine runners this host knows. Empty until one is registered (a node runner, a CI runner). */
const runners: RemoteCheckRunner[] = [];

export function registerRemoteCheckRunner(runner: RemoteCheckRunner): () => void {
  runners.push(runner);
  return () => { const i = runners.indexOf(runner); if (i >= 0) runners.splice(i, 1); };
}

export function remoteCheckRunners(): readonly RemoteCheckRunner[] {
  return runners;
}

/**
 * The host's lane: the real local runner, the registered off-machine runners,
 * and the light ceiling read from the live weight of the cards
 * (`restingCardGB`). Created on first use so a test that never delivers never
 * builds it.
 */
let hostLane: ReturnType<typeof createHeavyCheckLane> | null = null;
let hostLedger: CheckWeightLedger | null = null;

export function heavyCheckLaneFor(local: LocalCheckExec, lightCeilingGB: () => number | null): ReturnType<typeof createHeavyCheckLane> {
  if (!hostLane) {
    hostLedger = createCheckWeightLedger();
    hostLane = createHeavyCheckLane({ local, remotes: remoteCheckRunners, ledger: hostLedger, lightCeilingGB });
  }
  return hostLane;
}
