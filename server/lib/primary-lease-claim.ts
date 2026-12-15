/**
 * The side of the machine that takes over the primary lease (track T22 of
 * `openspec/changes/nodo-principale-a-mano`, MACHINE-26): `primary claim`, the
 * receiving end of a planned transfer, and the first object a person creates.
 * The holder side, its clocks and its rules live in `primary-lease.ts`.
 */
import type { ElapsedClocks } from "./primary-lease-clocks";
import type { LeaseObject, LeaseStore, LeaseWrite } from "./primary-lease-store";
import {
  callStore, elapsedSince, markNow, PrimaryLease, STORE_TIMEOUT_MS, TICK_MS, LEASE_MS, windowPassed,
  type ClockMark, type PrimaryLeaseDeps,
} from "./primary-lease";
import { PROCESS_NONCE } from "./primary-lease-instance";

export interface ClaimDeps {
  store: LeaseStore;
  clocks: ElapsedClocks | null;
  machineId: string;
  /** The process that claims (default: the running one); written in every object it sends. */
  nonce?: string;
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
 * only one write lands; the other stops before touching anything. `minEpoch`
 * keeps the lease epoch level with the role's when the role is already ahead.
 */
export async function claimPrimaryLease(deps: ClaimDeps, opts: { force?: boolean; minEpoch?: number } = {}): Promise<ClaimOutcome> {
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
      else if (opts.force || windowPassed(still)) break;
    }
    await deps.sleep(pollMs);
  }
  const prior = watch!;
  const stalled = !!prior.lease.from && prior.lease.state === "in_corso";
  const fromNonce = stalled ? prior.lease.fromNonce : prior.lease.nonce;
  const next: LeaseObject = {
    epoch: Math.max(prior.lease.epoch + 1, opts.minEpoch ?? 0), machineId: deps.machineId, state: "in_corso", seq: prior.lease.seq + 1,
    nonce: deps.nonce ?? PROCESS_NONCE, from: stalled ? prior.lease.from : prior.lease.machineId, ...(fromNonce ? { fromNonce } : {}),
  };
  return beginTransfer(deps, prior.etag, next);
}

/** The receiver of a planned switch picks up the in-progress state the holder wrote for it, renewing it at once. @knipignore consumed by the planned switch over the lease, which follows track T23 (the switch is refused while the lease is on). */
export async function adoptTransfer(deps: Omit<ClaimDeps, "sleep">): Promise<ClaimOutcome> {
  const { store, clocks } = deps;
  if (!clocks) return { ok: false, reason: "no_clock" };
  const res = await callStore(clocks, deps.storeTimeoutMs ?? STORE_TIMEOUT_MS, (s) => store.read(s));
  if (!res.ok) return { ok: false, reason: "store_error", detail: res.error };
  if (res.value.kind === "missing") return { ok: false, reason: "missing_object" };
  const { etag, lease } = res.value;
  if (lease.machineId !== deps.machineId || lease.state !== "in_corso") return { ok: false, reason: "lost_race" };
  return beginTransfer(deps, etag, { ...lease, seq: lease.seq + 1, nonce: deps.nonce ?? PROCESS_NONCE });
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
  /**
   * Per body, the mark of the FIRST send of it that got no answer. A retry of the same body
   * that finds it on the store adopts it from this mark, never from its own later one: the
   * body may have landed with the first send, and a lease that looks younger than it is lets
   * a third node claim while this one still believes it is the primary.
   */
  private readonly unanswered = new Map<string, ClockMark>();

  constructor(
    private readonly deps: Omit<ClaimDeps, "sleep">,
    private lease: LeaseObject,
    private etag: string,
    private mark: ClockMark,
  ) {}

  get epoch(): number { return this.lease.epoch; }

  /** The process this transfer writes as; the holder `finish` returns keeps it. */
  get nonce(): string { return this.deps.nonce ?? PROCESS_NONCE; }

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

  /** Writes the done state; on success (an answer, or the exact body found on the store after a late one) the returned holder is the primary. Null when the ETag moved (the old primary resumed). */
  async finish(holderDeps: Omit<PrimaryLeaseDeps, "store" | "clocks" | "machineId">): Promise<PrimaryLease | null> {
    const done = await this.write({ epoch: this.lease.epoch, machineId: this.deps.machineId, state: "fatto", seq: this.lease.seq + 1, nonce: this.nonce });
    if (!done) return null;
    return PrimaryLease.fromTransfer(
      { ...holderDeps, store: this.deps.store, clocks: this.deps.clocks, machineId: this.deps.machineId, nonce: this.nonce },
      { epoch: this.lease.epoch, seq: this.lease.seq, etag: this.etag, mark: done },
    );
  }

  private async write(next: LeaseObject): Promise<ClockMark | null> {
    const clocks = this.deps.clocks;
    if (!clocks) return null;
    const mark = markNow(clocks);
    const timeout = this.deps.storeTimeoutMs ?? STORE_TIMEOUT_MS;
    const res = await callStore(clocks, timeout, (s) => this.deps.store.write(next, { ifMatch: this.etag }, s));
    let etag: string | null = res.ok && res.value.kind === "written" ? res.value.etag : null;
    const key = bodyKey(next);
    if (!res.ok && !this.unanswered.has(key)) this.unanswered.set(key, mark);
    // No answer in time, or a 412 on a retry of a body an earlier send left unanswered (that send
    // landed and moved the ETag): the exact body we sent, at our epoch, machine and nonce, means it
    // landed and nobody wrote after it; anything else, it did not.
    if (!res.ok || (res.value.kind === "conflict" && this.unanswered.has(key))) {
      const read = await callStore(clocks, timeout, (s) => this.deps.store.read(s));
      if (read.ok && read.value.kind === "found" && sameLease(read.value.lease, next)) etag = read.value.etag;
    }
    if (etag === null) return null;
    // The mark taken before the write, or before the first unanswered send of this same body:
    // the lease started no later than that.
    const started = this.unanswered.get(bodyKey(next)) ?? mark;
    this.unanswered.clear();
    this.lease = next;
    this.etag = etag;
    this.mark = started;
    return started;
  }
}

function bodyKey(l: LeaseObject): string {
  return JSON.stringify([l.epoch, l.machineId, l.state, l.seq, l.from ?? null, l.nonce ?? null, l.fromNonce ?? null]);
}

function sameLease(a: LeaseObject, b: LeaseObject): boolean {
  return bodyKey(a) === bodyKey(b);
}

/** The very first object, by hand only: `If-None-Match: *`, so it never overwrites one that exists. @knipignore run by hand when the lease is first set up; no command wraps it yet. */
export async function initializeLease(store: LeaseStore, machineId: string, epoch: number, signal: AbortSignal = AbortSignal.timeout(STORE_TIMEOUT_MS)): Promise<LeaseWrite> {
  return store.write({ epoch, machineId, state: "fatto", seq: 0 }, { ifNoneMatch: "*" }, signal);
}
