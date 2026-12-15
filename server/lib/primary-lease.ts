/**
 * The primary lease (track T22 of `openspec/changes/nodo-principale-a-mano`,
 * requirement MACHINE-26): who is the primary is decided by ONE object in a
 * bucket, `{epoch, machineId, state, seq}`, only ever written with a
 * conditional request on the ETag last read.
 *
 * Time. The lease lasts 5 minutes with 15 s of margin, and no machine ever
 * compares its time of day with another's. The holder counts the elapsed time
 * since the START of its last successful renewal on its own two clocks
 * (`primary-lease-clocks.ts`) and takes the larger; an observer that wants to
 * claim waits until the same ETag stayed still for lease + margin on ITS OWN
 * elapsed time. The holder's mark precedes the write, the observer's first
 * sight is taken when its read has ANSWERED, so it follows the write however
 * slow the read was; and the observer counts its wait on the slower of its two
 * clocks, so a forward step of its wall clock below the divergence tolerance
 * cannot shorten it. The holder stops at least a margin before the observer
 * may act. When the two clocks of the holder disagree by more than 5 s, its
 * lease counts as expired until a conditional renewal succeeds.
 *
 * Every check reads the clocks again, never a cached answer. Asynchronous
 * effects carry a timeout shorter than the margin; a send also needs 30 s of
 * lease left and goes: "sending" row in the DB, read of the object confirming
 * ETag and epoch, send, at most once. A cron confirms ETag and epoch on the
 * object right before it starts.
 *
 * Slow store: an alarm after 2 failed renewals in a row; when, over a window
 * of lease + margin, the lease was valid less than half of the time, the
 * holder stops renewing and writes the resigned state (informative only). Nobody
 * claiming, it resumes by itself after the store answered well for a whole
 * window, with the next epoch and `If-Match` on the last ETag it saw.
 *
 * What this module does NOT do yet (track T23): feed `getPrimaryRole()`. The
 * API below is what those call sites will read.
 */
import { systemClocks, type ElapsedClocks } from "./primary-lease-clocks";
import {
  createS3LeaseStore, leaseConfigFromEnv, parseCredentials, type LeaseObject, type LeaseStore, type LeaseWrite,
} from "./primary-lease-store";

export const LEASE_MS = 5 * 60_000;
export const MARGIN_MS = 15_000;
/** Lease plus margin: how long an ETag must stay still before anybody else acts on it. */
export const WINDOW_MS = LEASE_MS + MARGIN_MS;
/** Two local clocks further apart than this since a mark: the lease counts as expired. */
export const CLOCK_DIVERGENCE_MS = 5_000;
/** A WhatsApp or Discord send starts only with at least this much lease left. */
export const SEND_MIN_REMAINING_MS = 30_000;
/** Default deadline of an asynchronous effect and of a call to the store; must stay below the margin. */
export const EFFECT_TIMEOUT_MS = 10_000;
export const STORE_TIMEOUT_MS = 10_000;
export const RENEW_EVERY_MS = 60_000;
export const RENEW_RETRY_MS = 15_000;
export const ALARM_AFTER_FAILED_RENEWALS = 2;
export const TICK_MS = 5_000;
/** Retries of the first read at boot when the store does not answer. */
export const BOOT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 60_000];

/** The way out a person takes when the store is slow, written in the alarm. */
export const MANUAL_WAY_OUT = "stop the service on this server, then run `bun run primary claim --force` on another machine";

export type LeasePhase = "starting" | "holding" | "resigned" | "retired";
export type EffectKind = "db_write" | "send" | "cron" | "store_write" | "node_call";
export type EffectRefusal = "no_clock" | "not_holding" | "expired" | "clocks_diverged" | "too_little_lease";
export type EffectCheck = { ok: true; remainingMs: number } | { ok: false; reason: EffectRefusal };

export type LeaseAlarm =
  | { kind: "no_clock"; message: string }
  | { kind: "config_broken"; message: string }
  | { kind: "unreachable_at_boot"; message: string }
  | { kind: "missing_object"; message: string }
  | { kind: "stalled_transfer"; message: string }
  | { kind: "renewals_failing"; failures: number; message: string }
  | { kind: "resigned"; message: string }
  | { kind: "retired"; epoch: number; machineId: string; message: string }
  | { kind: "resumed"; epoch: number; message: string }
  | { kind: "uncertain_send"; id: string; message: string };

/** A point on this machine's two clocks. */
export interface ClockMark { suspendAware: number; wall: number }

export function markNow(clocks: ElapsedClocks): ClockMark {
  return { suspendAware: clocks.suspendAwareMs(), wall: clocks.wallMs() };
}

/**
 * Elapsed time since a mark: the larger of the two clocks (what a holder counts
 * its lease on), the smaller (what a waiter counts its wait on: the side that
 * never shortens the wait), and whether they disagree beyond tolerance.
 */
export function elapsedSince(clocks: ElapsedClocks, mark: ClockMark): { elapsedMs: number; slowestMs: number; diverged: boolean } {
  const bySuspendAware = clocks.suspendAwareMs() - mark.suspendAware;
  const byWall = clocks.wallMs() - mark.wall;
  return {
    elapsedMs: Math.max(bySuspendAware, byWall),
    slowestMs: Math.min(bySuspendAware, byWall),
    diverged: Math.abs(bySuspendAware - byWall) > CLOCK_DIVERGENCE_MS,
  };
}

/**
 * `ended` is taken once the answer is in: what the answer shows was already on
 * the store at that point. A first sight of an ETag uses it, never the start of
 * the call, which can precede the write the answer shows by the whole call.
 */
type StoreCall<T> = { ok: true; value: T; ended: ClockMark } | { ok: false; error: string; ended: ClockMark };

/**
 * One call to the store under a deadline. A call that answered but took the
 * whole deadline or more counts as failed: "R2 answers well" means every call
 * under the timeout.
 */
async function callStore<T>(clocks: ElapsedClocks, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<StoreCall<T>> {
  const started = markNow(clocks);
  // The race, not only the signal: a call that ignores its signal must not hold the loop past the deadline.
  const result = await withEffectTimeout(timeoutMs, run);
  const ended = markNow(clocks);
  if (!result.ok) return { ok: false, error: result.timedOut ? "store timeout" : result.error, ended };
  if (elapsedSince(clocks, started).elapsedMs >= timeoutMs) return { ok: false, error: "store answered after the timeout", ended };
  return { ok: true, value: result.value, ended };
}

/** Runs an asynchronous effect with a deadline; the effect receives the signal that aborts it. */
export async function withEffectTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; error: string }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => { controller.abort(new Error("effect timeout")); resolve("timeout"); }, timeoutMs);
  });
  try {
    const result = await Promise.race([run(controller.signal).then((value) => ({ value })), deadline]);
    if (result === "timeout") return { ok: false, timedOut: true, error: "effect timeout" };
    return { ok: true, value: result.value };
  } catch (err) {
    return { ok: false, timedOut: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** One send, at most once (WhatsApp, Discord). `id` must come from the logical message, so a second primary rebuilding it gets the same one. */
export interface OutgoingSend {
  id: string;
  /** Synchronous DB write of the row with this id in state "sending". */
  recordSending(id: string): void;
  /** The send itself. `idempotencyKey` goes where the channel takes one (Discord `nonce` with `enforce_nonce`). */
  send(ctx: { idempotencyKey: string; signal: AbortSignal }): Promise<void>;
  /** Synchronous DB write of the outcome. "uncertain" is never retried, by anybody. */
  recordOutcome(id: string, outcome: "sent" | "uncertain"): void;
}

export type LeaseSendOutcome =
  | { outcome: "sent" }
  | { outcome: "uncertain"; error: string }
  | { outcome: "refused"; reason: EffectRefusal | "not_confirmed_on_store"; rowWritten: boolean };

/**
 * After a change of primary: the sends whose row says "sending" or
 * "uncertain" are NOT sent again, by the new primary either. They become
 * warnings for a person.
 * @knipignore consumed by track T23 of nodo-principale-a-mano, which rewires claim, switch, channels and the role onto the lease.
 */
export function sendsToReview<T extends { id: string; state: string }>(rows: T[]): T[] {
  return rows.filter((r) => r.state === "sending" || r.state === "uncertain");
}

export interface PrimaryLeaseDeps {
  /** Null when the settings are incomplete: the lease exists but can never be held. */
  store: LeaseStore | null;
  /** Null on Windows or without FFI: never valid, and the store is never touched. */
  clocks: ElapsedClocks | null;
  machineId: string;
  onAlarm?: (alarm: LeaseAlarm) => void;
  /** The lease became held (at boot, after a resume, after a finished transfer). */
  onAcquired?: (epoch: number) => void;
  /** The object names another holder or a newer epoch: this machine is no longer the primary. */
  onRetired?: (by: LeaseObject) => void;
  storeTimeoutMs?: number;
  effectTimeoutMs?: number;
  /** Why the store is null, for the alarm. */
  configProblem?: string;
}

/** The holder side, from boot on. One per process. */
export class PrimaryLease {
  private phase: LeasePhase = "starting";
  private epoch = 0;
  private seq = 0;
  private etag: string | null = null;
  /** Start of the last successful renewal. */
  private mark: ClockMark | null = null;
  /** Sticky: set when the clocks disagreed, cleared only by a successful conditional renewal. */
  private diverged = false;
  private acquiredAt: number | null = null;
  /** Spans of suspend-aware time during which the lease was valid, for the half-window rule. */
  private validSpans: Array<[number, number]> = [];
  private consecutiveFailures = 0;
  private nextRenewAt = 0;
  private bootAttempts = 0;
  private nextBootAttemptAt = 0;
  private override = false;
  private healthy: ClockMark | null = null;
  private lastSeen: { etag: string; lease: LeaseObject } | null = null;
  private staleWatch: { etag: string; since: ClockMark } | null = null;
  /** A take-over write whose answer never came back in time: it may have landed. Its mark precedes the write. */
  private unansweredTakeOver: { lease: LeaseObject; mark: ClockMark } | null = null;
  private alarmed = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private readonly storeTimeoutMs: number;
  private readonly effectTimeoutMs: number;

  constructor(private readonly deps: PrimaryLeaseDeps) {
    this.storeTimeoutMs = deps.storeTimeoutMs ?? STORE_TIMEOUT_MS;
    this.effectTimeoutMs = deps.effectTimeoutMs ?? EFFECT_TIMEOUT_MS;
    if (this.storeTimeoutMs >= MARGIN_MS || this.effectTimeoutMs >= MARGIN_MS) {
      throw new Error(`every asynchronous effect must time out below the ${MARGIN_MS} ms margin`);
    }
  }

  /** A holder born from a finished transfer (`LeaseTransfer.finish`). */
  static fromTransfer(deps: PrimaryLeaseDeps, held: { epoch: number; seq: number; etag: string; mark: ClockMark }): PrimaryLease {
    const lease = new PrimaryLease(deps);
    lease.becomeHolder(held.epoch, held.seq, held.etag, held.mark);
    return lease;
  }

  // --- Reading the state: always from the clocks, never from a cache ----------

  /** Lease time left now, 0 when not holding, expired or with clocks that disagree. */
  remainingMs(): number {
    const clocks = this.deps.clocks;
    if (!clocks || this.phase !== "holding" || !this.mark) return 0;
    const { elapsedMs, diverged } = elapsedSince(clocks, this.mark);
    if (diverged) this.noteDivergence();
    if (this.diverged) return 0;
    return Math.max(0, LEASE_MS - elapsedMs);
  }

  /** True while this machine may act as the primary. Recomputed on every call. */
  isPrimary(): boolean {
    if (this.override && this.phase === "starting") return true;
    return this.remainingMs() > 0;
  }

  /** The check every effect makes right before it starts. */
  checkEffect(kind: EffectKind): EffectCheck {
    if (!this.deps.clocks) return { ok: false, reason: "no_clock" };
    // "Write anyway" while the store is silent at boot covers this server's own DB and nodes only:
    // a send or a cron needs the object read, which is exactly what is missing.
    if (this.override && this.phase === "starting") {
      return kind === "db_write" || kind === "node_call" ? { ok: true, remainingMs: 0 } : { ok: false, reason: "not_holding" };
    }
    if (this.phase !== "holding") return { ok: false, reason: "not_holding" };
    const remainingMs = this.remainingMs();
    if (remainingMs <= 0) return { ok: false, reason: this.diverged ? "clocks_diverged" : "expired" };
    if (kind === "send" && remainingMs < SEND_MIN_REMAINING_MS) return { ok: false, reason: "too_little_lease" };
    return { ok: true, remainingMs };
  }

  /** May this machine open the WhatsApp device or answer on Discord now. */
  mayRunChannels(): boolean {
    return this.checkEffect("send").ok;
  }

  status(): { phase: LeasePhase; epoch: number; machineId: string; remainingMs: number; override: boolean; consecutiveFailures: number } {
    return {
      phase: this.phase, epoch: this.epoch, machineId: this.deps.machineId,
      remainingMs: this.remainingMs(), override: this.override, consecutiveFailures: this.consecutiveFailures,
    };
  }

  /** "Write anyway", by hand only: the store is silent at boot and a person accepts the risk. */
  writeAnyway(): boolean {
    if (this.phase !== "starting") return false;
    this.override = true;
    return true;
  }

  // --- Effects ---------------------------------------------------------------

  /** Reads the object and confirms it still carries our ETag and epoch. A newer holder retires this one. */
  async confirmOnStore(): Promise<boolean> {
    const { store, clocks } = this.deps;
    if (!store || !clocks || this.phase !== "holding") return false;
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.read(s));
    if (!res.ok || res.value.kind !== "found") return false;
    const { etag, lease } = res.value;
    if (etag === this.etag && lease.epoch === this.epoch && lease.machineId === this.deps.machineId) return true;
    if (this.isOwnLandedRenewal(lease)) { this.etag = etag; this.seq = lease.seq; return false; }
    // A read served before our latest renewal landed and answered after it: our own older
    // object, not a newer holder. Not confirmed, and nothing to retire for.
    if (this.isOwnOlderVersion(lease)) return false;
    this.retire(etag, lease);
    return false;
  }

  /** A cron with `host: principale`: lease valid, object confirmed, lease still valid, then it starts. */
  async runCron(start: () => void | Promise<void>): Promise<{ ran: true } | { ran: false; reason: EffectRefusal | "not_confirmed_on_store" }> {
    const before = this.checkEffect("cron");
    if (!before.ok) return { ran: false, reason: before.reason };
    if (!(await this.confirmOnStore())) return { ran: false, reason: "not_confirmed_on_store" };
    const after = this.checkEffect("cron");
    if (!after.ok) return { ran: false, reason: after.reason };
    await start();
    return { ran: true };
  }

  /**
   * A send, at most once, in this order: "sending" row in the DB, read of the
   * object confirming ETag and epoch, send right away. A send that times out
   * stays "uncertain" and is never repeated; it raises an alarm instead.
   */
  async sendOnce(msg: OutgoingSend): Promise<LeaseSendOutcome> {
    const row = this.checkEffect("db_write");
    if (!row.ok) return { outcome: "refused", reason: row.reason, rowWritten: false };
    msg.recordSending(msg.id);
    if (!(await this.confirmOnStore())) return { outcome: "refused", reason: "not_confirmed_on_store", rowWritten: true };
    const go = this.checkEffect("send");
    if (!go.ok) return { outcome: "refused", reason: go.reason, rowWritten: true };
    const sent = await withEffectTimeout(this.effectTimeoutMs, (signal) => msg.send({ idempotencyKey: msg.id, signal }));
    if (sent.ok) {
      if (this.checkEffect("db_write").ok) msg.recordOutcome(msg.id, "sent");
      return { outcome: "sent" };
    }
    if (this.checkEffect("db_write").ok) msg.recordOutcome(msg.id, "uncertain");
    this.alarm({ kind: "uncertain_send", id: msg.id, message: `send ${msg.id} has an uncertain outcome (${sent.error}): it is not repeated, check it by hand` });
    return { outcome: "uncertain", error: sent.error };
  }

  /**
   * A planned switch from the holder: the object names the receiving machine at
   * the next epoch, the in-progress state. From that write on this server is not the
   * primary; it resumes only if the transfer stalls (`tick`).
   */
  async handOver(toMachineId: string): Promise<{ ok: true; epoch: number } | { ok: false; reason: string }> {
    const { store, clocks } = this.deps;
    if (!store || !clocks || !this.etag) return { ok: false, reason: "not_holding" };
    const check = this.checkEffect("store_write");
    if (!check.ok) return { ok: false, reason: check.reason };
    const next: LeaseObject = { epoch: this.epoch + 1, machineId: toMachineId, state: "in_corso", seq: this.seq + 1, from: this.deps.machineId };
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.write(next, { ifMatch: this.etag! }, s));
    if (!res.ok) return { ok: false, reason: res.error };
    if (res.value.kind === "conflict") return { ok: false, reason: "conflict" };
    this.retire(res.value.etag, next);
    return { ok: true, epoch: next.epoch };
  }

  // --- The loop --------------------------------------------------------------

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One step of the loop; the timer calls it, tests call it directly. Never two at once. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const { store, clocks } = this.deps;
      if (!clocks) {
        this.alarmOnce({ kind: "no_clock", message: "no clock that counts suspend on this machine: it never holds the lease" });
        return;
      }
      if (!store) {
        this.alarmOnce({ kind: "config_broken", message: `the lease settings are incomplete (${this.deps.configProblem ?? "unknown"}): writes stay held` });
        return;
      }
      if (this.phase === "starting") await this.tickStarting(store, clocks);
      else if (this.phase === "holding") await this.tickHolding(store, clocks);
      else if (this.phase === "resigned") await this.tickResigned(store, clocks);
      else await this.tickRetired(store, clocks);
    } finally {
      this.ticking = false;
    }
  }

  private async tickStarting(store: LeaseStore, clocks: ElapsedClocks): Promise<void> {
    if (clocks.suspendAwareMs() < this.nextBootAttemptAt) return;
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.read(s));
    if (!res.ok) {
      this.alarmOnce({ kind: "unreachable_at_boot", message: `the lease store does not answer at boot (${res.error}): this server writes nothing by itself; retrying with backoff, "write anyway" is by hand only` });
      return this.bootBackoff(clocks);
    }
    if (res.value.kind === "missing") {
      this.alarmOnce({ kind: "missing_object", message: "the lease object does not exist: a person creates it (`initializeLease`), this server writes nothing by itself" });
      return this.bootBackoff(clocks);
    }
    const { etag, lease } = res.value;
    this.override = false;
    if (lease.machineId !== this.deps.machineId) return this.retire(etag, lease);
    this.epoch = lease.epoch;
    this.seq = lease.seq;
    this.etag = etag;
    if (lease.state === "dimesso") {
      this.phase = "resigned";
      this.lastSeen = { etag, lease };
      this.healthy = null;
      return;
    }
    if (lease.state === "in_corso") {
      // A transfer to this machine that a restart cut in the middle: the DB may be half restored.
      this.phase = "retired";
      this.lastSeen = { etag, lease };
      this.alarmOnce({ kind: "stalled_transfer", message: `the lease names this machine at epoch ${lease.epoch} but the transfer never finished: a person decides` });
      return;
    }
    const mark = markNow(clocks);
    const write = await callStore(clocks, this.storeTimeoutMs, (s) => store.write({ ...lease, seq: lease.seq + 1 }, { ifMatch: etag }, s));
    if (!write.ok) return this.bootBackoff(clocks);
    if (write.value.kind === "conflict") { this.nextBootAttemptAt = 0; return; }
    this.becomeHolder(lease.epoch, lease.seq + 1, write.value.etag, mark);
  }

  private bootBackoff(clocks: ElapsedClocks): void {
    const wait = BOOT_BACKOFF_MS[Math.min(this.bootAttempts, BOOT_BACKOFF_MS.length - 1)]!;
    this.bootAttempts += 1;
    this.nextBootAttemptAt = clocks.suspendAwareMs() + wait;
  }

  private async tickHolding(store: LeaseStore, clocks: ElapsedClocks): Promise<void> {
    this.remainingMs(); // notes a divergence, if any, before deciding
    if (!this.diverged && clocks.suspendAwareMs() < this.nextRenewAt) return;
    const renewed = await this.renew(store, clocks);
    if (renewed !== "failed") return;
    // Half-window rule, evaluated when a renewal fails: a holder valid less than half
    // of the last window stops renewing, so the ETag stays still and a claim can proceed.
    const now = clocks.suspendAwareMs();
    if (this.acquiredAt !== null && now - this.acquiredAt >= WINDOW_MS && this.validWithin(now - WINDOW_MS, now) < WINDOW_MS / 2) {
      await this.resign(store, clocks);
    }
  }

  private async renew(store: LeaseStore, clocks: ElapsedClocks): Promise<"renewed" | "failed" | "retired"> {
    const mark = markNow(clocks);
    const next: LeaseObject = { epoch: this.epoch, machineId: this.deps.machineId, state: "fatto", seq: this.seq + 1 };
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.write(next, { ifMatch: this.etag! }, s));
    if (res.ok && res.value.kind === "written") {
      this.etag = res.value.etag;
      this.seq = next.seq;
      this.mark = mark;
      this.diverged = false;
      this.consecutiveFailures = 0;
      this.addValidSpan(mark.suspendAware);
      this.nextRenewAt = mark.suspendAware + RENEW_EVERY_MS;
      return "renewed";
    }
    if (res.ok && res.value.kind === "conflict") {
      const read = await callStore(clocks, this.storeTimeoutMs, (s) => store.read(s));
      if (read.ok && read.value.kind === "found") {
        if (this.isOwnLandedRenewal(read.value.lease)) {
          // A renewal of ours landed after its deadline: keep the old mark, renew on the new ETag.
          this.etag = read.value.etag;
          this.seq = read.value.lease.seq;
          this.nextRenewAt = 0;
          return "failed";
        }
        if (!this.isOwnOlderVersion(read.value.lease)) {
          this.retire(read.value.etag, read.value.lease);
          return "retired";
        }
      }
    }
    this.consecutiveFailures += 1;
    this.nextRenewAt = clocks.suspendAwareMs() + RENEW_RETRY_MS;
    if (this.consecutiveFailures === ALARM_AFTER_FAILED_RENEWALS) {
      this.alarm({ kind: "renewals_failing", failures: this.consecutiveFailures, message: `${this.consecutiveFailures} lease renewals failed in a row. Way out by hand: ${MANUAL_WAY_OUT}` });
    }
    return "failed";
  }

  private async resign(store: LeaseStore, clocks: ElapsedClocks): Promise<void> {
    this.phase = "resigned";
    this.healthy = null;
    const resigned: LeaseObject = { epoch: this.epoch, machineId: this.deps.machineId, state: "dimesso", seq: this.seq + 1 };
    let etag = this.etag!;
    // Informative only: a claim waits for a still ETag, which stays still whether this write lands or not.
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.write(resigned, { ifMatch: etag }, s));
    if (res.ok && res.value.kind === "written") { etag = res.value.etag; this.seq = resigned.seq; }
    this.etag = etag;
    this.lastSeen = { etag, lease: res.ok && res.value.kind === "written" ? resigned : { epoch: this.epoch, machineId: this.deps.machineId, state: "fatto", seq: this.seq } };
    this.alarm({ kind: "resigned", message: `the lease was valid less than half of the last ${WINDOW_MS / 1000} s: this server stopped renewing. Way out by hand: ${MANUAL_WAY_OUT}` });
  }

  /**
   * Resigned: resume by itself only after the store answered well for a whole
   * window, every call under the timeout, and only on the last ETag it saw.
   */
  private async tickResigned(store: LeaseStore, clocks: ElapsedClocks): Promise<void> {
    const seen = this.lastSeen;
    if (!seen) return;
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.read(s));
    if (!res.ok || res.value.kind !== "found") { this.healthy = null; return; }
    if (res.value.etag !== seen.etag) {
      if (this.adoptLandedTakeOver(res.value.etag, res.value.lease)) return;
      const { lease } = res.value;
      // A write of ours (the resigned state, a late renewal) that landed after its deadline:
      // still our object, nobody else wrote. Follow it and keep counting the healthy window.
      if (lease.machineId !== this.deps.machineId || lease.epoch !== seen.lease.epoch || lease.seq <= seen.lease.seq) {
        return this.retire(res.value.etag, lease);
      }
      this.lastSeen = { etag: res.value.etag, lease };
      this.etag = res.value.etag;
      this.seq = lease.seq;
    }
    const current = this.lastSeen!;
    if (!this.healthy) { this.healthy = res.ended; return; }
    const streak = elapsedSince(clocks, this.healthy);
    if (streak.diverged) { this.healthy = res.ended; return; }
    if (streak.elapsedMs < WINDOW_MS) return;
    await this.takeOver(store, clocks, current.etag, current.lease.epoch + 1, current.lease.seq + 1, "the store answered well for a whole window");
  }

  /** Retired: the only thing left is a transfer from this machine that stalled. */
  private async tickRetired(store: LeaseStore, clocks: ElapsedClocks): Promise<void> {
    const seen = this.lastSeen;
    if (!seen || seen.lease.state !== "in_corso" || seen.lease.from !== this.deps.machineId) return;
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.read(s));
    if (!res.ok || res.value.kind !== "found") return;
    if (res.value.etag !== seen.etag) {
      if (this.adoptLandedTakeOver(res.value.etag, res.value.lease)) return;
      this.lastSeen = { etag: res.value.etag, lease: res.value.lease };
      this.staleWatch = { etag: res.value.etag, since: res.ended };
      return;
    }
    if (!this.staleWatch || this.staleWatch.etag !== seen.etag) { this.staleWatch = { etag: seen.etag, since: res.ended }; return; }
    const still = elapsedSince(clocks, this.staleWatch.since);
    if (still.diverged) { this.staleWatch = { etag: seen.etag, since: res.ended }; return; }
    if (still.elapsedMs < WINDOW_MS) return;
    // An epoch above the stalled one: whatever the receiver wrote locally at that epoch is stale.
    await this.takeOver(store, clocks, seen.etag, seen.lease.epoch + 1, seen.lease.seq + 1, `the transfer at epoch ${seen.lease.epoch} stalled`);
  }

  private async takeOver(store: LeaseStore, clocks: ElapsedClocks, ifMatch: string, epoch: number, seq: number, why: string): Promise<void> {
    const mark = markNow(clocks);
    const next: LeaseObject = { epoch, machineId: this.deps.machineId, state: "fatto", seq };
    const res = await callStore(clocks, this.storeTimeoutMs, (s) => store.write(next, { ifMatch }, s));
    if (!res.ok) { this.healthy = null; this.unansweredTakeOver = { lease: next, mark }; return; }
    this.unansweredTakeOver = null;
    if (res.value.kind === "conflict") {
      // Somebody moved the ETag: stay down, and say who when the store tells.
      this.phase = "retired";
      this.lastSeen = null;
      const read = await callStore(clocks, this.storeTimeoutMs, (s) => store.read(s));
      if (read.ok && read.value.kind === "found") this.retire(read.value.etag, read.value.lease);
      return;
    }
    this.becomeHolder(epoch, seq, res.value.etag, mark);
    this.alarm({ kind: "resumed", epoch, message: `this server resumed the lease at epoch ${epoch}: ${why}` });
  }

  // --- Internals ---------------------------------------------------------------

  private becomeHolder(epoch: number, seq: number, etag: string, mark: ClockMark): void {
    this.phase = "holding";
    this.epoch = epoch;
    this.seq = seq;
    this.etag = etag;
    this.mark = mark;
    this.diverged = false;
    this.override = false;
    this.consecutiveFailures = 0;
    this.acquiredAt = mark.suspendAware;
    this.validSpans = [];
    this.addValidSpan(mark.suspendAware);
    this.nextRenewAt = mark.suspendAware + RENEW_EVERY_MS;
    this.lastSeen = null;
    this.staleWatch = null;
    this.deps.onAcquired?.(epoch);
  }

  /**
   * The object is exactly the take-over this machine wrote without an answer in
   * time: it landed. Hold from the mark taken before that write, which is when
   * the lease started; an expired one is renewed with If-Match on the next tick.
   */
  private adoptLandedTakeOver(etag: string, lease: LeaseObject): boolean {
    const sent = this.unansweredTakeOver;
    if (!sent || lease.machineId !== sent.lease.machineId || lease.epoch !== sent.lease.epoch || lease.seq !== sent.lease.seq || lease.state !== sent.lease.state) return false;
    this.unansweredTakeOver = null;
    this.becomeHolder(lease.epoch, lease.seq, etag, sent.mark);
    this.nextRenewAt = 0;
    this.alarm({ kind: "resumed", epoch: lease.epoch, message: `this server resumed the lease at epoch ${lease.epoch}: its take-over landed after the deadline` });
    return true;
  }

  /** Our own object at our epoch, no newer than what we know: an old answer, not another holder. */
  private isOwnOlderVersion(lease: LeaseObject): boolean {
    return lease.machineId === this.deps.machineId && lease.epoch === this.epoch && lease.seq <= this.seq;
  }

  private isOwnLandedRenewal(lease: LeaseObject): boolean {
    return this.phase === "holding" && lease.machineId === this.deps.machineId && lease.epoch === this.epoch && lease.state === "fatto" && lease.seq > this.seq;
  }

  private retire(etag: string, lease: LeaseObject): void {
    this.phase = "retired";
    this.override = false;
    this.lastSeen = { etag, lease };
    this.staleWatch = null;
    this.alarm({ kind: "retired", epoch: lease.epoch, machineId: lease.machineId, message: `the lease names ${lease.machineId} at epoch ${lease.epoch} (${lease.state}): this server is not the primary` });
    this.deps.onRetired?.(lease);
  }

  private noteDivergence(): void {
    if (this.diverged) return;
    this.diverged = true;
    const now = this.deps.clocks!.suspendAwareMs();
    for (const span of this.validSpans) span[1] = Math.min(span[1], now);
    this.nextRenewAt = 0;
  }

  private addValidSpan(from: number): void {
    const to = from + LEASE_MS;
    const last = this.validSpans[this.validSpans.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else this.validSpans.push([from, to]);
    const horizon = from - 2 * WINDOW_MS;
    this.validSpans = this.validSpans.filter(([, end]) => end >= horizon);
  }

  private validWithin(from: number, to: number): number {
    let total = 0;
    for (const [a, b] of this.validSpans) total += Math.max(0, Math.min(b, to) - Math.max(a, from));
    return total;
  }

  private alarm(alarm: LeaseAlarm): void {
    this.deps.onAlarm?.(alarm);
  }

  private alarmOnce(alarm: LeaseAlarm): void {
    if (this.alarmed.has(alarm.kind)) return;
    this.alarmed.add(alarm.kind);
    this.alarm(alarm);
  }
}

// --- Claim and transfer: the side of the machine that takes over ---------------

export interface ClaimDeps {
  store: LeaseStore;
  clocks: ElapsedClocks | null;
  machineId: string;
  /** Waits that many ms; the CLI passes a real sleep, tests advance fake clocks. */
  sleep: (ms: number) => Promise<void>;
  pollMs?: number;
  /** Stop waiting after this much elapsed time without a still ETag (default 30 minutes). */
  giveUpAfterMs?: number;
  storeTimeoutMs?: number;
}

export type ClaimOutcome =
  | { ok: true; transfer: LeaseTransfer }
  | { ok: false; reason: "no_clock" | "missing_object" | "already_holder" | "lost_race" | "gave_up" | "store_error"; detail?: string };

/**
 * `primary claim`: wait until the same ETag stayed still for lease + margin on
 * this machine's own elapsed time (unless `force`, by hand), then write the
 * next epoch the in-progress state with `If-Match` on it. Of two claims on the same ETag
 * only one write lands; the other stops before touching anything.
 * @knipignore consumed by track T23 of nodo-principale-a-mano, which rewires claim, switch, channels and the role onto the lease.
 */
export async function claimPrimaryLease(deps: ClaimDeps, opts: { force?: boolean } = {}): Promise<ClaimOutcome> {
  const { store, clocks } = deps;
  if (!clocks) return { ok: false, reason: "no_clock" };
  const timeout = deps.storeTimeoutMs ?? STORE_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? TICK_MS;
  const begun = markNow(clocks);
  let watch: { etag: string; lease: LeaseObject; since: ClockMark } | null = null;
  for (;;) {
    if (elapsedSince(clocks, begun).elapsedMs > (deps.giveUpAfterMs ?? 30 * 60_000)) return { ok: false, reason: "gave_up" };
    const res = await callStore(clocks, timeout, (s) => store.read(s));
    if (res.ok && res.value.kind === "missing") return { ok: false, reason: "missing_object" };
    if (res.ok && res.value.kind === "found") {
      const { etag, lease } = res.value;
      if (lease.machineId === deps.machineId && lease.state === "fatto") return { ok: false, reason: "already_holder" };
      // First sight once the read answered: a slow read must not date the ETag before its own write.
      if (!watch || watch.etag !== etag) watch = { etag, lease, since: res.ended };
    }
    if (watch) {
      const still = elapsedSince(clocks, watch.since);
      // Own clocks that disagree cannot measure the wait: it starts over, which only makes it longer.
      if (still.diverged) watch = { ...watch, since: markNow(clocks) };
      // Both clocks past the window (the larger, as the spec counts; the slower, so a wall
      // step below the tolerance cannot shorten the wait).
      else if (opts.force || (still.elapsedMs >= WINDOW_MS && still.slowestMs >= WINDOW_MS)) break;
    }
    await deps.sleep(pollMs);
  }
  const prior = watch!;
  const next: LeaseObject = { epoch: prior.lease.epoch + 1, machineId: deps.machineId, state: "in_corso", seq: prior.lease.seq + 1, from: prior.lease.from && prior.lease.state === "in_corso" ? prior.lease.from : prior.lease.machineId };
  return beginTransfer(deps, prior.etag, next);
}

/** The receiver of a planned switch picks up the the in-progress state the holder wrote for it, renewing it at once. @knipignore consumed by track T23 of nodo-principale-a-mano, which rewires claim, switch, channels and the role onto the lease. */
export async function adoptTransfer(deps: Omit<ClaimDeps, "sleep">): Promise<ClaimOutcome> {
  const { store, clocks } = deps;
  if (!clocks) return { ok: false, reason: "no_clock" };
  const res = await callStore(clocks, deps.storeTimeoutMs ?? STORE_TIMEOUT_MS, (s) => store.read(s));
  if (!res.ok) return { ok: false, reason: "store_error", detail: res.error };
  if (res.value.kind === "missing") return { ok: false, reason: "missing_object" };
  const { etag, lease } = res.value;
  if (lease.machineId !== deps.machineId || lease.state !== "in_corso") return { ok: false, reason: "lost_race" };
  return beginTransfer(deps, etag, { ...lease, seq: lease.seq + 1 });
}

async function beginTransfer(deps: Omit<ClaimDeps, "sleep">, ifMatch: string, next: LeaseObject): Promise<ClaimOutcome> {
  const clocks = deps.clocks!;
  const mark = markNow(clocks);
  const res = await callStore(clocks, deps.storeTimeoutMs ?? STORE_TIMEOUT_MS, (s) => deps.store.write(next, { ifMatch }, s));
  if (!res.ok) return { ok: false, reason: "store_error", detail: res.error };
  if (res.value.kind === "conflict") return { ok: false, reason: "lost_race" };
  return { ok: true, transfer: new LeaseTransfer(deps, next, res.value.etag, mark) };
}

/**
 * A transfer under way on the receiving machine: the in-progress state, renewed with
 * `If-Match` while the DB is restored. Nothing is written in the DB before
 * `finish` landed the done state.
 */
export class LeaseTransfer {
  constructor(
    private readonly deps: Omit<ClaimDeps, "sleep">,
    private lease: LeaseObject,
    private etag: string,
    private mark: ClockMark,
  ) {}

  get epoch(): number { return this.lease.epoch; }

  /** Never: the DB is written only by the holder `finish` returns. */
  mayWriteDb(): false { return false; }

  /** The the in-progress state is still ours and fresh: renewed less than a lease ago, clocks in agreement. */
  isAlive(): boolean {
    const clocks = this.deps.clocks;
    if (!clocks) return false;
    const { elapsedMs, diverged } = elapsedSince(clocks, this.mark);
    return !diverged && elapsedMs < LEASE_MS;
  }

  async renew(): Promise<boolean> {
    return (await this.write({ ...this.lease, seq: this.lease.seq + 1 })) !== null;
  }

  /** Writes the done state; on success the returned holder is the primary. Null when the ETag moved (the old primary resumed). */
  async finish(holderDeps: Omit<PrimaryLeaseDeps, "store" | "clocks" | "machineId">): Promise<PrimaryLease | null> {
    const done = await this.write({ epoch: this.lease.epoch, machineId: this.deps.machineId, state: "fatto", seq: this.lease.seq + 1 });
    if (!done) return null;
    return PrimaryLease.fromTransfer(
      { ...holderDeps, store: this.deps.store, clocks: this.deps.clocks, machineId: this.deps.machineId },
      { epoch: this.lease.epoch, seq: this.lease.seq, etag: this.etag, mark: done },
    );
  }

  private async write(next: LeaseObject): Promise<ClockMark | null> {
    const clocks = this.deps.clocks;
    if (!clocks) return null;
    const mark = markNow(clocks);
    const res = await callStore(clocks, this.deps.storeTimeoutMs ?? STORE_TIMEOUT_MS, (s) => this.deps.store.write(next, { ifMatch: this.etag }, s));
    if (!res.ok || res.value.kind !== "written") return null;
    this.lease = next;
    this.etag = res.value.etag;
    this.mark = mark;
    return mark;
  }
}

/** The very first object, by hand only: `If-None-Match: *`, so it never overwrites one that exists. @knipignore consumed by track T23 of nodo-principale-a-mano, which rewires claim, switch, channels and the role onto the lease. */
export async function initializeLease(store: LeaseStore, machineId: string, epoch: number, signal: AbortSignal = AbortSignal.timeout(STORE_TIMEOUT_MS)): Promise<LeaseWrite> {
  return store.write({ epoch, machineId, state: "fatto", seq: 0 }, { ifNoneMatch: "*" }, signal);
}


// --- From the settings, and the one instance of the process --------------------

/**
 * The lease this process holds, built from the environment and the secret
 * store; null when the lease is off (no setting at all), which leaves the
 * server exactly as it was before the lease existed.
 */
export function createPrimaryLeaseFromEnv(deps: {
  machineId: string;
  readSecret: (name: string) => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} & Pick<PrimaryLeaseDeps, "onAlarm" | "onAcquired" | "onRetired">): PrimaryLease | null {
  const config = leaseConfigFromEnv(deps.env);
  if (config.kind === "off") return null;
  const platform = deps.platform ?? process.platform;
  // Windows never holds the lease: no clock, so the store is never even read.
  const clocks = platform === "win32" ? null : systemClocks(platform);
  const store = config.kind === "on"
    ? createS3LeaseStore(config.settings, { credentials: async () => parseCredentials(await deps.readSecret(config.settings.credentialsSecret)) })
    : null;
  return new PrimaryLease({
    store, clocks, machineId: deps.machineId,
    onAlarm: deps.onAlarm, onAcquired: deps.onAcquired, onRetired: deps.onRetired,
    configProblem: config.kind === "broken" ? `missing ${config.missing.join(", ")}` : undefined,
  });
}

let active: PrimaryLease | null = null;

/** Set once at boot when the lease is configured. */
export function setActivePrimaryLease(lease: PrimaryLease | null): void {
  active = lease;
}

/** The lease of this process, or null when it is off. The call sites that decide "I am the primary" read it (track T23). @knipignore consumed by track T23 of nodo-principale-a-mano, which rewires claim, switch, channels and the role onto the lease. */
export function getPrimaryLease(): PrimaryLease | null {
  return active;
}
