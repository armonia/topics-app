// How many sessions the cloud account takes at once, measured by Topics itself and kept honest:
// a measurement raises the seats, a quota refusal lowers them until the window restarts.
import { CloudApiError } from "./api";

/** What the measurement needs from the sessions API (the real one satisfies it). */
export interface SlotProbeApi {
  defaultEnvironmentId(): Promise<{ id: string }>;
  createSession(input: {
    title: string; prompt: string; source: { repo: string; revision: string };
    deliveryBranch: string; model: string; environmentId: string;
  }): Promise<string>;
  stopSession(id: string): Promise<unknown>;
}

/** Seats never offered above this, however many probe sessions the account accepted. */
export const CLOUD_SLOTS_CEILING = 32;

/**
 * Opens tiny Haiku sessions one by one up to `max` and stops at the first refusal, then closes
 * every one it opened. Returns how many were accepted and the refusal text, if any.
 */
export async function measureCloudSlots(
  api: SlotProbeApi,
  repo: string,
  max: number = CLOUD_SLOTS_CEILING,
  stamp: () => number = Date.now,
): Promise<{ accepted: number; refusal: string | null; refusalError: unknown }> {
  const env = await api.defaultEnvironmentId();
  const open: string[] = [];
  let refusal: string | null = null;
  let refusalError: unknown = null;
  while (open.length < max && refusal === null) {
    try {
      open.push(await api.createSession({
        title: `slot probe ${open.length + 1}`,
        prompt: "Reply with the single word ok. Use no tools.",
        source: { repo, revision: "main" },
        deliveryBranch: `slot-probe/${stamp()}-${open.length}`,
        model: "claude-haiku-4-5",
        environmentId: env.id,
      }));
    } catch (err) {
      refusal = err instanceof Error ? err.message : String(err);
      refusalError = err;
    }
  }
  await Promise.all(open.map((s) => api.stopSession(s).catch(() => undefined)));
  return { accepted: open.length, refusal, refusalError };
}

/** A usage or quota answer (429, «usage limit», «quota»): the account is out of allowance, not broken. */
export function isQuotaRefusal(err: unknown): boolean {
  if (err instanceof CloudApiError && err.status === 429) return true;
  const text = err instanceof Error ? err.message : String(err ?? "");
  return /usage limit|quota|rate.?limit|too many requests|limit reached/i.test(text);
}

/** Thrown from a launch the quota refused: the lane puts the card back in the queue with these words. */
export class CloudQuotaError extends Error {
  readonly reason = "cloud_quota";
  constructor(message: string) { super(message); this.name = "CloudQuotaError"; }
}

/**
 * No account may take the card now (quota, pace, repository): the lane keeps it waiting on the cloud
 * with these words, on the machine it was given.
 */
export class CloudWaitError extends Error {
  readonly reason = "cloud_wait";
  constructor(message: string) { super(message); this.name = "CloudWaitError"; }
}

export interface CloudSlotsSnapshot {
  /** Seats offered now; null until the first measurement. */
  slots: number | null;
  /** The last measured number, whatever the quota hold says. */
  measured: number | null;
  /** Why the number last changed, in words a person reads; null before any change. */
  reason: string | null;
  changedAt: number | null;
  /** When a quota hold ends (ms epoch); null when none is active. */
  holdUntil: number | null;
}

export interface CloudSlotsOptions {
  now?: () => number;
  /** Runs one measurement; null = not possible now (no repository known, no login). */
  measure: () => Promise<{ accepted: number; refusal: string | null; refusalError?: unknown } | null>;
  /** Re-measure at most this often (default 6 h). */
  everyMs?: number;
  /** How long a quota refusal holds the seats down (default 30 min); the next refusal doubles it, up to 5 h. */
  holdMs?: number;
}

export function createCloudSlots(opts: CloudSlotsOptions) {
  const now = opts.now ?? Date.now;
  const everyMs = opts.everyMs ?? 6 * 3_600_000;
  const baseHoldMs = opts.holdMs ?? 30 * 60_000;
  let measured: number | null = null;
  let measuredAt = -Infinity;
  let reason: string | null = null;
  let changedAt: number | null = null;
  let holdUntil = 0;
  let strikes = 0;
  let measuring: Promise<void> | null = null;

  const change = (why: string) => { reason = why; changedAt = now(); };
  const holdActive = () => holdUntil > now();

  function slots(): number | null {
    if (measured === null) return null;
    return holdActive() ? 0 : measured;
  }

  function quotaRefused(why: string) {
    const ms = Math.min(baseHoldMs * 2 ** strikes, 10 * baseHoldMs);
    strikes += 1;
    holdUntil = now() + ms;
    change(`limite di uso raggiunto, posti a 0 per ${Math.round(ms / 60_000)} min: ${why.slice(0, 120)}`); // allow-italian: the text a person reads
    // The window may have restarted by then: measure again as soon as the hold ends.
    measuredAt = Math.min(measuredAt, holdUntil - everyMs);
  }

  return {
    slots,
    snapshot(): CloudSlotsSnapshot {
      return { slots: slots(), measured, reason, changedAt, holdUntil: holdActive() ? holdUntil : null };
    },
    quotaRefused,
    /** Measures when due (start-up, then every `everyMs`, and once a hold has ended). One at a time. */
    measureIfDue(): Promise<void> {
      if (measuring) return measuring;
      if (holdActive() || now() - measuredAt < everyMs) return Promise.resolve();
      measuring = (async () => {
        try {
          const r = await opts.measure();
          if (!r) return;
          measuredAt = now();
          const before = measured;
          measured = r.accepted;
          strikes = r.refusal && isQuotaRefusal(r.refusalError ?? r.refusal) ? strikes : 0;
          if (r.refusal && isQuotaRefusal(r.refusalError ?? r.refusal)) quotaRefused(r.refusal);
          else if (before !== r.accepted) {
            change(r.refusal ? `misurati ${r.accepted} posti, poi rifiuto: ${r.refusal.slice(0, 120)}` : `misurati ${r.accepted} posti, nessun rifiuto`); // allow-italian: the text a person reads
          }
        } catch { /* a failed probe changes nothing: the next beat tries again */ }
      })().finally(() => { measuring = null; });
      return measuring;
    },
  };
}
