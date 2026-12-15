/**
 * Fakes shared by the primary lease tests (MACHINE-26): a machine's kernel
 * clocks, a bucket with S3/R2 ETags, one machine's view of it with its own
 * network, a channel that drops a repeated nonce, and the helpers that boot a
 * holder and let time pass. Every clock goes through `clocksFor("linux", ...)`,
 * so the choice of CLOCK_BOOTTIME is under test too.
 */
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { clocksFor, type ElapsedClocks } from "./primary-lease-clocks";
import type { LeaseObject, LeaseRead, LeaseStore, LeaseWrite, WriteCondition } from "./primary-lease-store";
import { PrimaryLease, STORE_TIMEOUT_MS, TICK_MS, type LeaseAlarm, type OutgoingSend } from "./primary-lease";

/** Linux `clock_gettime` ids, written here as the kernel defines them, not imported: the module's constant is under test. */
const CLOCK_MONOTONIC = 1;
const CLOCK_BOOTTIME = 7;

/** One machine's kernel clocks. `run` is time passing with the system awake. */
export class FakeMachine {
  boot = 5_000_000;
  mono = 5_000_000;
  wall: number;
  readonly clocks: ElapsedClocks;
  constructor(readonly name: string, wallOffsetMs = 0) {
    this.wall = 1_765_000_000_000 + wallOffsetMs;
    this.clocks = clocksFor("linux", {
      clockGettimeNs: (id) => (id === CLOCK_BOOTTIME ? this.boot : id === CLOCK_MONOTONIC ? this.mono : Number.NaN) * 1e6,
    }, () => this.wall)!;
  }
  run(ms: number): void { this.boot += ms; this.mono += ms; this.wall += ms; }
  /** System suspend: CLOCK_BOOTTIME counts it, CLOCK_MONOTONIC does not; the wall clock only once corrected. */
  suspend(ms: number, wallCorrected: boolean): void { this.boot += ms; if (wallCorrected) this.wall += ms; }
  jumpWall(ms: number): void { this.wall += ms; }
}

type Mode = "ok" | "down" | "slow";

/** The bucket: ETag = MD5 of the body, as on S3/R2. */
export class FakeBucket {
  object: { etag: string; lease: LeaseObject } | null = null;
  put(lease: LeaseObject): string {
    const etag = `"${createHash("md5").update(JSON.stringify(lease)).digest("hex")}"`;
    this.object = { etag, lease: { ...lease } };
    return etag;
  }
  view(machine: FakeMachine): FakeView { return new FakeView(this, machine); }
}

/** What one machine sees of the bucket, with its own network. */
export class FakeView implements LeaseStore {
  mode: Mode | ((op: "read" | "write") => Mode) = "ok";
  reads: number[] = [];
  writes: Array<{ lease: LeaseObject; condition: WriteCondition; outcome: string }> = [];
  events: string[] = [];
  afterRead: (() => Promise<void>) | null = null;
  /** Runs once before the next read is served: time spent by the request on its way in. */
  beforeRead: (() => Promise<void>) | null = null;
  beforeWrite: (() => Promise<void>) | null = null;
  constructor(private readonly bucket: FakeBucket, private readonly machine: FakeMachine) {}
  private decide(op: "read" | "write"): Mode { return typeof this.mode === "function" ? this.mode(op) : this.mode; }
  async read(): Promise<LeaseRead> {
    const mode = this.decide("read");
    this.reads.push(this.machine.boot);
    if (mode === "down") throw new Error("unreachable");
    if (mode === "slow") this.machine.run(STORE_TIMEOUT_MS + 1_000);
    const before = this.beforeRead;
    this.beforeRead = null;
    if (before) await before();
    this.events.push("r2_read");
    const o = this.bucket.object;
    const result: LeaseRead = o ? { kind: "found", etag: o.etag, lease: { ...o.lease } } : { kind: "missing" };
    const hook = this.afterRead;
    this.afterRead = null;
    if (hook) await hook();
    return result;
  }
  async write(lease: LeaseObject, condition: WriteCondition): Promise<LeaseWrite> {
    const hook = this.beforeWrite;
    this.beforeWrite = null;
    if (hook) await hook();
    const mode = this.decide("write");
    if (mode === "down") { this.writes.push({ lease, condition, outcome: "down" }); throw new Error("unreachable"); }
    if (mode === "slow") this.machine.run(STORE_TIMEOUT_MS + 1_000);
    const current = this.bucket.object;
    const matches = "ifMatch" in condition ? current?.etag === condition.ifMatch : current === null;
    if (!matches) { this.writes.push({ lease, condition, outcome: "conflict" }); return { kind: "conflict" }; }
    const etag = this.bucket.put(lease);
    this.writes.push({ lease, condition, outcome: "written" });
    return { kind: "written", etag };
  }
}

/** Discord with `enforce_nonce`: a second post with the same nonce is not delivered again. */
export class FakeChannel {
  attempts = 0;
  delivered: string[] = [];
  constructor(private readonly enforceNonce: boolean) {}
  post(nonce: string, text: string): void {
    this.attempts += 1;
    if (this.enforceNonce && this.delivered.some((d) => d.startsWith(`${nonce}:`))) return;
    this.delivered.push(`${nonce}:${text}`);
  }
}

export interface Holder { lease: PrimaryLease; view: FakeView; alarms: LeaseAlarm[]; retired: LeaseObject[]; acquired: number[] }

export type LeaseExtra = Partial<ConstructorParameters<typeof PrimaryLease>[0]>;

export function makeLease(bucket: FakeBucket, machine: FakeMachine, extra: LeaseExtra = {}): Holder {
  const view = bucket.view(machine);
  const alarms: LeaseAlarm[] = [];
  const retired: LeaseObject[] = [];
  const acquired: number[] = [];
  const lease = new PrimaryLease({
    store: view, clocks: machine.clocks, machineId: machine.name,
    onAlarm: (a) => alarms.push(a), onRetired: (l) => retired.push(l), onAcquired: (e) => acquired.push(e),
    ...extra,
  });
  return { lease, view, alarms, retired, acquired };
}

export async function bootHolder(bucket: FakeBucket, machine: FakeMachine, extra: LeaseExtra = {}): Promise<Holder> {
  const h = makeLease(bucket, machine, extra);
  await h.lease.tick();
  expect(h.lease.isPrimary()).toBe(true);
  return h;
}

/** Time passes on every machine listed; the leases listed tick every `step`. */
export async function runFor(ms: number, machines: FakeMachine[], leases: PrimaryLease[], step = TICK_MS, each?: () => void): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    for (const m of machines) m.run(step);
    for (const l of leases) await l.tick();
    each?.();
  }
}

export function serverAtEpoch3(): { bucket: FakeBucket; server: FakeMachine; mac: FakeMachine } {
  const bucket = new FakeBucket();
  bucket.put({ epoch: 3, machineId: "server", state: "fatto", seq: 0 });
  return { bucket, server: new FakeMachine("server"), mac: new FakeMachine("mac") };
}

export function outgoing(id: string, db: Map<string, string>, send: OutgoingSend["send"], events?: string[]): OutgoingSend {
  return {
    id,
    rowState: (rowId) => db.get(rowId) ?? null,
    recordSending: (rowId) => { events?.push("row"); db.set(rowId, "sending"); },
    send,
    recordOutcome: (rowId, outcome) => db.set(rowId, outcome),
  };
}
