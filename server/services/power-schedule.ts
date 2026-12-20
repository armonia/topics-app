/**
 * Power around scheduled work: stay awake just before a job, and optionally
 * wake the machine for one.
 *
 * Keep-awake (keep-awake.ts) holds an idle-sleep assertion while a turn is in
 * flight. A scheduled job or card that is about to start is not a turn yet, so
 * a Mac that idles into sleep a minute before 03:00 misses the 03:00 job. Two
 * opt-in additions close that gap:
 *
 *   - Lead time (`preJobAwakeMinutes`, default 0 = off): the assertion is also
 *     held while the next due job starts within that many minutes. The window
 *     is strictly in the future, so an overdue job that never starts cannot
 *     hold the machine awake forever, and the lead is clamped.
 *   - Scheduled wake (`scheduleWakeEnabled`, default off, macOS only): a
 *     one-shot `pmset schedule wake` shortly before the next due job, so a
 *     sleeping Mac comes back for it. pmset needs root, so it runs only through
 *     `sudo -n` (never a prompt) with a timeout (never a hang). A refusal is
 *     logged once and kept as the reason the status route shows.
 *
 * The decisions are pure functions; the boot wiring passes the clock, the
 * database read and the command runner.
 */
import type { Database } from "bun:sqlite";
import { execFile } from "node:child_process";

/** The longest lead accepted: a bigger one would turn "just before" into "always". */
export const MAX_PRE_JOB_AWAKE_MINUTES = 30;
/** How long before the job the wake is set: time to wake, reconnect and tick. */
export const WAKE_BEFORE_JOB_MS = 2 * 60_000;
/** pmset is given this long; past it the attempt counts as failed, never waited on. */
const PMSET_TIMEOUT_MS = 10_000;

/** Clamp a stored lead to [0, MAX]; null, NaN and negatives mean off. */
export function normalizePreJobAwakeMinutes(raw: number | null | undefined): number {
  if (raw == null || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(MAX_PRE_JOB_AWAKE_MINUTES, Math.floor(raw));
}

/**
 * The next instant a scheduled job (cards included: they are jobs with a
 * `card` action) is due, strictly after `now`. Disabled, deleted, shadow and
 * not-yet-approved jobs never run here, so they do not count.
 */
export function nextDueInstant(db: Database, now: Date): Date | null {
  const row = db.query(`SELECT MIN(next_run_at) AS next FROM scheduled_jobs
    WHERE enabled = 1 AND deleted_at IS NULL AND shadow = 0 AND awaiting_owner = 0
      AND next_run_at IS NOT NULL AND next_run_at > ?`).get(now.toISOString()) as { next: string | null } | null;
  if (!row?.next) return null;
  const due = new Date(row.next);
  return Number.isNaN(due.getTime()) ? null : due;
}

/** True while the next due job starts within the lead: (now, now + lead]. */
export function shouldHoldForJob(nextDue: Date | null, now: Date, leadMinutes: number): boolean {
  const lead = normalizePreJobAwakeMinutes(leadMinutes);
  if (lead === 0 || !nextDue) return false;
  const delta = nextDue.getTime() - now.getTime();
  return delta > 0 && delta <= lead * 60_000;
}

/**
 * When to wake the machine for the next due job, or null when no wake is
 * needed. The machine is awake right now (this code runs), so a job inside the
 * awake window (the lead, at least the wake margin) is covered by the
 * assertion; only a later one can fall while it sleeps.
 */
export function wakeInstantFor(nextDue: Date | null, now: Date, leadMinutes: number): Date | null {
  if (!nextDue) return null;
  const covered = Math.max(normalizePreJobAwakeMinutes(leadMinutes) * 60_000, WAKE_BEFORE_JOB_MS);
  if (nextDue.getTime() - now.getTime() <= covered) return null;
  return new Date(nextDue.getTime() - WAKE_BEFORE_JOB_MS);
}

/** pmset's date argument, `MM/dd/yy HH:mm:ss` on the local clock. */
export function pmsetDate(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(at.getMonth() + 1)}/${p(at.getDate())}/${p(at.getFullYear() % 100)} ${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}`;
}

/** The argv for scheduling (or cancelling) a one-shot wake: sudo never prompts. */
export function pmsetWakeCommand(at: Date, cancel = false): { cmd: string; args: string[] } {
  const verb = cancel ? ["schedule", "cancel", "wake"] : ["schedule", "wake"];
  return { cmd: "sudo", args: ["-n", "pmset", ...verb, pmsetDate(at)] };
}

export type RunCommand = (cmd: string, args: string[]) => Promise<{ ok: boolean; output: string }>;

const runWithTimeout: RunCommand = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: PMSET_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
    resolve({ ok: !error, output: `${stderr || ""}${stdout || ""}`.trim() || (error ? error.message : "") });
  });
});

export interface WakeStatus {
  enabled: boolean;
  /** The wake currently set by Topics, ISO, or null. */
  scheduledFor: string | null;
  /** Why no wake can be set (not macOS, sudo refused), or null. */
  blockedReason: string | null;
}

export interface WakeSchedulerDeps {
  enabled: () => boolean;
  leadMinutes: () => number;
  nextDue: (now: Date) => Date | null;
  now?: () => Date;
  platform?: NodeJS.Platform;
  /** Replaceable so a test never runs sudo or pmset. */
  run?: RunCommand;
  log?: (line: string) => void;
}

let lastStatus: WakeStatus = { enabled: false, scheduledFor: null, blockedReason: null };

/** The status of the running scheduler, for `/api/system/power`. */
export function currentWakeStatus(): WakeStatus {
  return lastStatus;
}

export function createWakeScheduler(deps: WakeSchedulerDeps) {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? runWithTimeout;
  const now = deps.now ?? (() => new Date());
  let scheduled: Date | null = null;
  let blockedReason: string | null = null;
  let busy = false;

  function publish(enabled: boolean) {
    lastStatus = { enabled, scheduledFor: scheduled ? scheduled.toISOString() : null, blockedReason };
  }

  async function tick(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const enabled = deps.enabled();
      if (!enabled) {
        // Turning it off forgets a refusal, so turning it on again retries once.
        blockedReason = null;
        scheduled = null;
        return publish(false);
      }
      if (platform !== "darwin") {
        blockedReason = "Scheduled wake is available on macOS only.";
        return publish(true);
      }
      if (blockedReason) return publish(true);
      const instant = now();
      const target = wakeInstantFor(deps.nextDue(instant), instant, deps.leadMinutes());
      if (!target || (scheduled && scheduled.getTime() === target.getTime())) return publish(true);
      if (scheduled && scheduled.getTime() > instant.getTime()) {
        // The job moved: drop the wake set for it. A failure here only costs one spurious wake.
        const c = pmsetWakeCommand(scheduled, true);
        await run(c.cmd, c.args);
      }
      scheduled = null;
      const c = pmsetWakeCommand(target);
      const result = await run(c.cmd, c.args);
      if (result.ok) {
        scheduled = target;
        deps.log?.(`[power] wake scheduled for ${target.toISOString()}`);
      } else {
        blockedReason = `pmset could not run without a password (sudo -n): ${result.output || "refused"}`;
        deps.log?.(`[power] scheduled wake unavailable: ${blockedReason}`);
      }
      publish(true);
    } catch (error) {
      blockedReason = `Scheduled wake failed: ${(error as Error).message}`;
      deps.log?.(`[power] ${blockedReason}`);
      publish(true);
    } finally {
      busy = false;
    }
  }

  return { tick };
}
