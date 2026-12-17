/**
 * HEAVY PRE-REVIEW CHECKS GO TO A REMOTE QUEUE; ONLY THE MEASURED-LIGHT ONES STAY.
 *
 * A board's pre-review checks run on this machine by default (`review-checks.ts`),
 * and they are the bursts that decide how many cards fit: 22 rounds of 24-26/10
 * peaked at p50 1.5, p90 4.0, max 4.8 GB, while the agent next to them holds a
 * few hundred MB. With a remote queue configured, every check runs THERE unless
 * this machine has measured it under the light line, in memory AND in time.
 *
 * CONFIGURATION, empty by default (the queue is off and every check runs here,
 * as before): `TOPICS_HEAVY_CHECK_QUEUE` is the command line that sends a
 * command elsewhere, with `{cwd}` and `{cmd}` placeholders, each replaced by
 * its single-quoted value, e.g. `offload --posix -C {cwd} -- {cmd}`. What it
 * reaches (a node, a CI runner, a box on the LAN) is the adapter's business,
 * named nowhere in this repo. `TOPICS_LIGHT_CHECK_MAX_MB` and
 * `TOPICS_LIGHT_CHECK_MAX_S` move the light line.
 *
 * THE LIGHT LINE. 512 MB and 60 s: the static gate (`gates:fast`) measured
 * 0.2-0.4 GB for 10-40 s, a unit shard or a `tsc` of the whole repo 1.5-4 GB for
 * minutes. A check never measured here is not light: it goes to the queue
 * (fail toward off this machine). Its weight is learned from the local runs, so
 * a check that ran here before the queue was configured keeps its measure.
 *
 * In memory, like the other peaks: a restart forgets the measures, and every
 * check goes to the queue until it is measured again, which is the cautious
 * direction.
 */
import { isCiEvidenceCheck, type ReviewCheck } from "../../shared/board";

export interface CheckWeight { peakMB: number; durationMs: number; at: number }

export interface HeavyCheckQueueConfig {
  /** Command template with `{cwd}` and `{cmd}`; empty = queue off. */
  command: string;
  lightMaxMB: number;
  lightMaxMs: number;
}

export const DEFAULT_LIGHT_CHECK_MAX_MB = 512;
export const DEFAULT_LIGHT_CHECK_MAX_MS = 60_000;

/** The queue as this server's environment configures it. */
export function heavyCheckQueueConfig(env: Record<string, string | undefined> = process.env): HeavyCheckQueueConfig {
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    command: (env.TOPICS_HEAVY_CHECK_QUEUE ?? "").trim(),
    lightMaxMB: num(env.TOPICS_LIGHT_CHECK_MAX_MB, DEFAULT_LIGHT_CHECK_MAX_MB),
    lightMaxMs: num(env.TOPICS_LIGHT_CHECK_MAX_S, DEFAULT_LIGHT_CHECK_MAX_MS / 1000) * 1000,
  };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Where one check runs, and the shell line that runs it. */
export interface CheckRoute { where: "local" | "remote"; cmd: string; reason: string }

export function createHeavyCheckQueue(deps: { config?: () => HeavyCheckQueueConfig; now?: () => number } = {}) {
  const config = deps.config ?? (() => heavyCheckQueueConfig());
  const now = deps.now ?? Date.now;
  const weights = new Map<string, CheckWeight>();
  const keyOf = (check: Pick<ReviewCheck, "cmd">) => check.cmd.trim();

  function isLight(check: Pick<ReviewCheck, "cmd">, cfg: HeavyCheckQueueConfig): boolean {
    const w = weights.get(keyOf(check));
    return !!w && w.peakMB <= cfg.lightMaxMB && w.durationMs <= cfg.lightMaxMs;
  }

  return {
    /** A check that ran HERE: its tree peak and duration, the higher of the recent runs kept. */
    record(check: Pick<ReviewCheck, "cmd">, peakMB: number | null, durationMs: number): void {
      if (peakMB == null || !Number.isFinite(peakMB) || peakMB <= 0 || !Number.isFinite(durationMs)) return;
      const old = weights.get(keyOf(check));
      weights.set(keyOf(check), {
        peakMB: Math.max(peakMB, old?.peakMB ?? 0),
        durationMs: Math.max(durationMs, old?.durationMs ?? 0),
        at: now(),
      });
    },

    weightOf(check: Pick<ReviewCheck, "cmd">): CheckWeight | null {
      return weights.get(keyOf(check)) ?? null;
    },

    /** Local when the queue is off or the check is measured light; else the queue's command line. */
    route(check: ReviewCheck, cwd: string): CheckRoute {
      const cfg = config();
      if (!cfg.command) return { where: "local", cmd: check.cmd, reason: "no remote queue configured" };
      if (isLight(check, cfg)) return { where: "local", cmd: check.cmd, reason: `measured light (≤ ${cfg.lightMaxMB} MB, ≤ ${Math.round(cfg.lightMaxMs / 1000)} s)` };
      const cmd = cfg.command.replace(/\{cwd\}/g, quote(cwd)).replace(/\{cmd\}/g, quote(check.cmd));
      return { where: "remote", cmd, reason: weights.has(keyOf(check)) ? "measured heavy" : "never measured here" };
    },

    /**
     * The memory a board's checks will add ON THIS MACHINE, in GB: the highest
     * measured peak among the checks that stay local; null when one of them
     * stays local unmeasured (the caller keeps its own price then).
     */
    localBurstGB(checks: readonly ReviewCheck[]): number | null {
      const cfg = config();
      let peak = 0;
      for (const c of checks) {
        if (isCiEvidenceCheck(c)) continue;
        if (cfg.command && !isLight(c, cfg)) continue;
        const w = weights.get(keyOf(c));
        if (!w) return null;
        peak = Math.max(peak, w.peakMB);
      }
      return peak / 1024;
    },
  };
}

export type HeavyCheckQueue = ReturnType<typeof createHeavyCheckQueue>;

/** The server's one queue: the check runner routes through it, the admission reads its bursts. */
export const heavyCheckQueue: HeavyCheckQueue = createHeavyCheckQueue();
