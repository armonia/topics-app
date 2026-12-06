// Cloud seats: no cap of ours, sessions open while the account accepts them. A real refusal
// (429, usage or quota limit) lowers them for a while; the measurement is information for the cloud row.

import { CloudApiError } from "./api";

/** What the probe needs of the cloud API (a `CloudApi`, or a fake in tests). */
export interface SlotProbeApi {
  defaultEnvironmentId(): Promise<{ id: string }>;
  createSession(input: {
    title: string; prompt: string; source: { repo: string; revision: string };
    deliveryBranch: string; model: string; environmentId: string;
  }): Promise<string>;
  stopSession(sid: string): Promise<unknown>;
}

/** Upper bound of one measurement: every probe session spends a few seconds of Haiku. */
export const CLOUD_SLOT_PROBE_MAX = 32;

/**
 * Opens tiny Haiku sessions in steps (1, 2, 4, 8, ...) up to `max`, stops at the first refusal,
 * then stops every session it opened. `accepted` is how many were open at once.
 */
export async function measureCloudSlots(api: SlotProbeApi, opts: { repo: string; max?: number }): Promise<{ accepted: number; refusal: string | null }> {
  const max = Math.max(1, opts.max ?? CLOUD_SLOT_PROBE_MAX);
  const env = await api.defaultEnvironmentId();
  const open: string[] = [];
  let refusal: string | null = null;
  try {
    for (let target = 1; !refusal && open.length < max; target = Math.min(target * 2, max)) {
      // One step opens its sessions together: the account sees them at once, as it sees real cards.
      const batch = await Promise.allSettled(Array.from({ length: target - open.length }, (_, i) => api.createSession({
        title: `slot probe ${open.length + i + 1}`,
        prompt: "Reply with the single word ok. Use no tools.",
        source: { repo: opts.repo, revision: "main" },
        deliveryBranch: `slot-probe/${Date.now()}-${open.length + i}`,
        model: "claude-haiku-4-5",
        environmentId: env.id,
      })));
      for (const r of batch) {
        if (r.status === "fulfilled") open.push(r.value);
        else refusal ??= r.reason instanceof Error ? r.reason.message : String(r.reason);
      }
      if (target >= max) break;
    }
  } finally {
    await Promise.all(open.map((s) => api.stopSession(s).catch(() => undefined)));
  }
  return { accepted: open.length, refusal };
}

/** Is this launch error the account saying «limit reached» (429, usage or quota limit)? */
export function isCloudQuotaRefusal(err: unknown): boolean {
  if (err instanceof CloudApiError && err.status === 429) return true;
  const s = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\b429\b|usage limit|rate limit|quota|too many (concurrent )?sessions|limit reached/i.test(s);
}

export interface CloudSlotState {
  /** Seats the overflow may use now: null = no cap (the account decides); a number only while lowered for quota. */
  slots: number | null;
  /** The last measured number: information for the cloud row, never a cap. */
  measured: number | null;
  /** Why the number last changed, in words for the cloud row. */
  reason: string | null;
  changedAt: number | null;
  /** While lowered for quota: when the seats go back to `measured`. */
  loweredUntil: number | null;
}

/** How long seats stay lowered after a quota refusal with no published reset. */
export const CLOUD_QUOTA_HOLD_MS = 30 * 60_000;

export interface CloudSlotGovernor {
  state(): CloudSlotState;
  /** The seats to offer now (raising them back first when the lowered window is over). */
  slots(): number | null;
  /** A measurement finished: recorded for the cloud row only, the seats stay uncapped. */
  measured(accepted: number, refusal: string | null): void;
  /** The account refused a launch for quota: seats drop to what runs now, until the window reopens. */
  quotaRefused(liveSessions: number, why: string, resetAt?: number | null): void;
}

export function createCloudSlotGovernor(deps: { now?: () => number; holdMs?: number } = {}): CloudSlotGovernor {
  const now = deps.now ?? Date.now;
  const holdMs = deps.holdMs ?? CLOUD_QUOTA_HOLD_MS;
  const s: CloudSlotState = { slots: null, measured: null, reason: null, changedAt: null, loweredUntil: null };
  const change = (slots: number | null, reason: string) => { s.slots = slots; s.reason = reason; s.changedAt = now(); };
  const reopen = () => {
    if (s.loweredUntil !== null && now() >= s.loweredUntil) {
      s.loweredUntil = null;
      change(null, "quota window reopened: no cap again");
    }
  };
  const governor: CloudSlotGovernor = {
    state() { reopen(); return { ...s }; },
    slots() { reopen(); return s.slots; },
    measured(accepted, refusal) {
      if (accepted <= 0) {
        // Nothing accepted is a quota answer, not a capacity: keep the last measure and lower for now.
        if (refusal && isCloudQuotaRefusal(refusal)) governor.quotaRefused(0, refusal);
        return;
      }
      s.measured = accepted;
      const why = refusal ? `measured ${accepted} sessions at once (then refused: ${refusal.slice(0, 80)})` : `measured ${accepted} sessions at once, none refused`;
      if (s.loweredUntil === null) change(null, why);
      else s.reason = `${s.reason}; ${why}`;
    },
    quotaRefused(liveSessions, why, resetAt) {
      const lowered = Math.max(0, liveSessions);
      s.loweredUntil = resetAt && resetAt > now() ? resetAt : now() + holdMs;
      change(lowered, `quota limit (${why.slice(0, 80)}): lowered to ${lowered} until ${new Date(s.loweredUntil).toISOString()}`);
    },
  };
  return governor;
}

/** The server's one governor: the dispatcher reads its seats, the cloud node lowers them, the boot measures. */
export const cloudSlotGovernor = createCloudSlotGovernor();

/** How often the server measures again (one measurement costs at most `CLOUD_SLOT_PROBE_MAX` tiny Haiku sessions). */
export const CLOUD_SLOT_PROBE_EVERY_MS = 12 * 3_600_000;

/** Measures now and then every `everyMs`; returns the stop. A failed measurement keeps the last number. */
export function startCloudSlotProbe(api: SlotProbeApi, opts: { repo: string; governor?: CloudSlotGovernor; everyMs?: number; log?: (msg: string, err?: unknown) => void }): () => void {
  const governor = opts.governor ?? cloudSlotGovernor;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await measureCloudSlots(api, { repo: opts.repo });
      governor.measured(r.accepted, r.refusal);
      opts.log?.(`[claude-cloud] measured seats: ${r.accepted}${r.refusal ? ` (refusal: ${r.refusal.slice(0, 80)})` : ""}`);
    } catch (err) {
      opts.log?.("[claude-cloud] seat measurement failed", err);
    } finally { running = false; }
  };
  void run();
  const timer = setInterval(() => void run(), opts.everyMs ?? CLOUD_SLOT_PROBE_EVERY_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
