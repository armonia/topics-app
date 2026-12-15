/**
 * MACHINE-26 (track T22): the primary lease, with a fake bucket and fake
 * clocks. One `describe` per scenario of the requirement, named after it.
 * Every clock goes through `clocksFor("linux", ...)`, so the choice of
 * CLOCK_BOOTTIME is under test too.
 *
 * @covers MACHINE-26
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { clocksFor, type ElapsedClocks } from "./primary-lease-clocks";
import {
  type LeaseObject, type LeaseRead, type LeaseStore, type LeaseWrite, type WriteCondition,
} from "./primary-lease-store";
import {
  EFFECT_TIMEOUT_MS, elapsedSince,
  LEASE_MS, MANUAL_WAY_OUT, MARGIN_MS, markNow, PrimaryLease, sendsToReview, SEND_MIN_REMAINING_MS,
  STORE_TIMEOUT_MS, TICK_MS, WINDOW_MS, type LeaseAlarm, type OutgoingSend,
} from "./primary-lease";
import { adoptTransfer, claimPrimaryLease, initializeLease } from "./primary-lease-claim";
import {
  bootHoldStatus, releaseBootHoldByHand, releaseBootHoldForLease, resetBootHold, startLeaseBootHold,
} from "./primary-boot-hold";
import { isBootHoldActive } from "./primary-role";

// --- Fakes -------------------------------------------------------------------

/** Linux `clock_gettime` ids, written here as the kernel defines them, not imported: the module's constant is under test. */
const CLOCK_MONOTONIC = 1;
const CLOCK_BOOTTIME = 7;

/** One machine's kernel clocks. `run` is time passing with the system awake. */
class FakeMachine {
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
class FakeBucket {
  object: { etag: string; lease: LeaseObject } | null = null;
  put(lease: LeaseObject): string {
    const etag = `"${createHash("md5").update(JSON.stringify(lease)).digest("hex")}"`;
    this.object = { etag, lease: { ...lease } };
    return etag;
  }
  view(machine: FakeMachine): FakeView { return new FakeView(this, machine); }
}

/** What one machine sees of the bucket, with its own network. */
class FakeView implements LeaseStore {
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
class FakeChannel {
  attempts = 0;
  delivered: string[] = [];
  constructor(private readonly enforceNonce: boolean) {}
  post(nonce: string, text: string): void {
    this.attempts += 1;
    if (this.enforceNonce && this.delivered.some((d) => d.startsWith(`${nonce}:`))) return;
    this.delivered.push(`${nonce}:${text}`);
  }
}

interface Holder { lease: PrimaryLease; view: FakeView; alarms: LeaseAlarm[]; retired: LeaseObject[]; acquired: number[] }

function makeLease(bucket: FakeBucket, machine: FakeMachine, extra: Partial<ConstructorParameters<typeof PrimaryLease>[0]> = {}): Holder {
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

async function bootHolder(bucket: FakeBucket, machine: FakeMachine, extra: Partial<ConstructorParameters<typeof PrimaryLease>[0]> = {}): Promise<Holder> {
  const h = makeLease(bucket, machine, extra);
  await h.lease.tick();
  expect(h.lease.isPrimary()).toBe(true);
  return h;
}

/** Time passes on every machine listed; the leases listed tick every `step`. */
async function runFor(ms: number, machines: FakeMachine[], leases: PrimaryLease[], step = TICK_MS, each?: () => void): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    for (const m of machines) m.run(step);
    for (const l of leases) await l.tick();
    each?.();
  }
}

function serverAtEpoch3(): { bucket: FakeBucket; server: FakeMachine; mac: FakeMachine } {
  const bucket = new FakeBucket();
  bucket.put({ epoch: 3, machineId: "server", state: "fatto", seq: 0 });
  return { bucket, server: new FakeMachine("server"), mac: new FakeMachine("mac") };
}

function outgoing(id: string, db: Map<string, string>, send: OutgoingSend["send"], events?: string[]): OutgoingSend {
  return {
    id,
    recordSending: (rowId) => { events?.push("row"); db.set(rowId, "sending"); },
    send,
    recordOutcome: (rowId, outcome) => db.set(rowId, outcome),
  };
}

afterEach(() => resetBootHold());

// --- Scenarios of MACHINE-26 --------------------------------------------------------

describe("MACHINE-26 riavvio del server con il Mac spento", () => {
  test("renews with If-Match and writes within 5 s, without waiting for the sleeping nodes", async () => {
    const { bucket, server } = serverAtEpoch3();
    const before = bucket.object!.etag;
    startLeaseBootHold({ role: { state: () => ({ epoch: 3, primaryMachineId: "server" }), epoch: () => 3 } as never, onChange: () => {} });
    expect(isBootHoldActive()).toBe(true);
    const bootedAt = server.boot;
    const h = makeLease(bucket, server, { onAcquired: () => releaseBootHoldForLease() });
    await h.lease.tick();
    expect(h.lease.isPrimary()).toBe(true);
    expect(isBootHoldActive()).toBe(false);
    expect(server.boot - bootedAt).toBeLessThan(5_000);
    expect(h.view.writes).toHaveLength(1);
    expect(h.view.writes[0]!.condition).toEqual({ ifMatch: before });
    expect(bootHoldStatus().missing).toEqual([]);
  });

  test("every renewal moves the ETag (seq), so a live holder never looks still", async () => {
    const { bucket, server } = serverAtEpoch3();
    const h = await bootHolder(bucket, server);
    const etags = new Set([bucket.object!.etag]);
    await runFor(3 * 60_000, [server], [h.lease], TICK_MS, () => etags.add(bucket.object!.etag));
    expect(etags.size).toBeGreaterThanOrEqual(4);
  });
});

describe("MACHINE-26 orologi sfasati di 10 secondi", () => {
  test("the Mac, 10 s ahead, waits a still ETag for lease + margin on its own elapsed time; the server stopped first", async () => {
    const { bucket, server } = serverAtEpoch3();
    const mac = new FakeMachine("mac", 10_000);
    const s = await bootHolder(bucket, server);
    s.view.mode = "down"; // the server loses the store, the Mac does not
    let now = 0;
    let lastServerPrimaryAt = 0;
    const sleep = async (ms: number) => {
      server.run(ms); mac.run(ms); now += ms;
      await s.lease.tick();
      if (s.lease.isPrimary()) lastServerPrimaryAt = now;
    };
    const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", sleep });
    expect(claim.ok).toBe(true);
    expect(now).toBeGreaterThanOrEqual(WINDOW_MS);
    expect(lastServerPrimaryAt).toBeLessThan(LEASE_MS);
    expect(now - lastServerPrimaryAt).toBeGreaterThanOrEqual(MARGIN_MS);
    expect(s.lease.checkEffect("db_write").ok).toBe(false);
  });

  test("a read of 9.8 s and a +4.9 s step of the claimer's wall clock still leave a margin between the holder's last valid instant and the claim", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server); // renewal mark at t = 0, next renewal at 60 s
    await runFor(50_200, [server, mac], [s.lease], 100);
    let now = 50_200;
    let lastServerPrimaryAt = -1;
    const view = bucket.view(mac);
    // The Mac's first read leaves at 50.2 s and is served at 60 s, right after the server's
    // last renewal; then the server dies. The answer is back at 60 s.
    view.beforeRead = async () => {
      server.run(9_800); mac.run(9_800); now += 9_800;
      await s.lease.tick();
    };
    let stepped = false;
    const sleep = async (ms: number) => {
      server.run(ms); mac.run(ms); now += ms;
      if (s.lease.isPrimary()) lastServerPrimaryAt = now;
      if (!stepped && now >= 100_000) { mac.jumpWall(4_900); stepped = true; }
    };
    const claim = await claimPrimaryLease({ store: view, clocks: mac.clocks, machineId: "mac", sleep, pollMs: 100 });
    expect(claim.ok).toBe(true);
    expect(s.view.writes.filter((w) => w.outcome === "written")).toHaveLength(2); // boot and the 60 s renewal
    expect(lastServerPrimaryAt).toBeGreaterThan(60_000 + LEASE_MS - 1_000);
    expect(now - lastServerPrimaryAt).toBeGreaterThanOrEqual(MARGIN_MS);
  });

  test("a step of the claimer's own wall clock during the wait starts the wait over", async () => {
    const { bucket, server } = serverAtEpoch3();
    const mac = new FakeMachine("mac", 10_000);
    await bootHolder(bucket, server); // then the server dies: no more ticks
    let now = 0;
    const sleep = async (ms: number) => {
      mac.run(ms); now += ms;
      if (now === 100_000) mac.jumpWall(10_000);
    };
    const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", sleep });
    expect(claim.ok).toBe(true);
    expect(now).toBeGreaterThanOrEqual(100_000 + WINDOW_MS);
  });
});

describe("MACHINE-26 sospensione del guest oltre la lease", () => {
  test("wall clock not corrected yet: elapsed >= 10 min, clocks diverge, no effect starts until an If-Match renewal", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    const mark = markNow(server.clocks);
    server.suspend(10 * 60_000, false);
    expect(elapsedSince(server.clocks, mark).elapsedMs).toBeGreaterThanOrEqual(10 * 60_000);
    expect(s.lease.isPrimary()).toBe(false);
    expect(s.lease.checkEffect("db_write")).toEqual({ ok: false, reason: "clocks_diverged" });
    const db = new Map<string, string>();
    const send = await s.lease.sendOnce(outgoing("m1", db, async () => { throw new Error("must not send"); }));
    expect(send).toEqual({ outcome: "refused", reason: "clocks_diverged", rowWritten: false });
    let cronRan = false;
    expect((await s.lease.runCron(() => { cronRan = true; })).ran).toBe(false);
    expect(cronRan).toBe(false);
    // Nobody claimed: the conditional renewal succeeds and the lease is valid again.
    await s.lease.tick();
    expect(s.lease.isPrimary()).toBe(true);
  });

  test("wall clock corrected: both clocks say 10 min, the lease is expired", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    server.suspend(10 * 60_000, true);
    expect(s.lease.checkEffect("db_write")).toEqual({ ok: false, reason: "expired" });
  });
});

describe("MACHINE-26 pausa della VM dall'host", () => {
  async function pausedWhileMacClaims() {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    // The host pauses the VM: no clock of the guest moves. The Mac's do.
    const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    if (!claim.ok) throw new Error("claim failed");
    expect(await claim.transfer.finish({})).not.toBeNull();
    // The VM resumes before chrony corrects anything: locally the lease still looks valid.
    expect(s.lease.checkEffect("send").ok).toBe(true);
    return { s, bucket };
  }

  test("the first send reads the store, finds another epoch, does not leave, and the server retires", async () => {
    const { s } = await pausedWhileMacClaims();
    const db = new Map<string, string>();
    let sent = 0;
    const out = await s.lease.sendOnce(outgoing("m1", db, async () => { sent += 1; }));
    expect(out.outcome).toBe("refused");
    expect(sent).toBe(0);
    expect(s.lease.status().phase).toBe("retired");
    expect(s.retired[0]).toMatchObject({ epoch: 4, machineId: "mac" });
  });

  test("the first cron reads the store, finds another epoch, does not start", async () => {
    const { s } = await pausedWhileMacClaims();
    let ran = false;
    expect(await s.lease.runCron(() => { ran = true; })).toEqual({ ran: false, reason: "not_confirmed_on_store" });
    expect(ran).toBe(false);
    expect(s.lease.isPrimary()).toBe(false);
  });
});

describe("MACHINE-26 il server fermato torna dopo un claim (SIGSTOP/SIGCONT)", () => {
  test("the first effect after SIGCONT finds the lease expired, and the first renewal retires the server", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    // SIGSTOP: the kernel clocks run, the process does not tick.
    const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", sleep: async (ms) => { server.run(ms); mac.run(ms); } });
    expect(claim.ok).toBe(true);
    // SIGCONT
    expect(s.lease.checkEffect("db_write")).toEqual({ ok: false, reason: "expired" });
    expect(s.lease.isPrimary()).toBe(false);
    const db = new Map<string, string>();
    const out = await s.lease.sendOnce(outgoing("m1", db, async () => {}));
    expect(out).toEqual({ outcome: "refused", reason: "expired", rowWritten: false });
    expect(db.size).toBe(0);
    await s.lease.tick();
    expect(s.lease.status().phase).toBe("retired");
    expect(s.retired[0]!.epoch).toBe(4);
  });
});

describe("MACHINE-26 un effetto lento non sfora la lease", () => {
  test("every asynchronous deadline is below the margin; a deadline at the margin is refused", () => {
    expect(EFFECT_TIMEOUT_MS).toBeLessThan(MARGIN_MS);
    expect(STORE_TIMEOUT_MS).toBeLessThan(MARGIN_MS);
    const machine = new FakeMachine("server");
    expect(() => new PrimaryLease({ store: null, clocks: machine.clocks, machineId: "server", effectTimeoutMs: MARGIN_MS })).toThrow();
    expect(() => new PrimaryLease({ store: null, clocks: machine.clocks, machineId: "server", storeTimeoutMs: MARGIN_MS })).toThrow();
  });

  test("a send needs 30 s of lease left; a DB write is a synchronous check down to the last ms", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    server.run(LEASE_MS - SEND_MIN_REMAINING_MS - 1_000);
    expect(s.lease.checkEffect("send").ok).toBe(true);
    server.run(2_000);
    expect(s.lease.checkEffect("send")).toEqual({ ok: false, reason: "too_little_lease" });
    const dbCheck = s.lease.checkEffect("db_write");
    expect(dbCheck).not.toBeInstanceOf(Promise);
    expect(dbCheck.ok).toBe(true);
    server.run(SEND_MIN_REMAINING_MS);
    expect(s.lease.checkEffect("db_write").ok).toBe(false);
  });

  test("a send that hangs is cut at its deadline, and a store call that hangs counts as a failed renewal", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server, { effectTimeoutMs: 30, storeTimeoutMs: 30 });
    const db = new Map<string, string>();
    const out = await s.lease.sendOnce(outgoing("m1", db, () => new Promise(() => {})));
    expect(out.outcome).toBe("uncertain");
    s.view.write = () => new Promise(() => {});
    server.run(60_000);
    await s.lease.tick();
    expect(s.lease.status().consecutiveFailures).toBe(1);
  });

  test("a store answer slower than the timeout counts as a failure even when it answered", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    s.view.mode = "slow";
    server.run(60_000);
    await s.lease.tick();
    expect(s.lease.status().consecutiveFailures).toBe(1);
  });
});

describe("MACHINE-26 un invio scaduto non parte due volte", () => {
  test("delivered then timed out: 'uncertain', an alarm, the nonce used, and nobody sends it again after a change of primary", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server, { effectTimeoutMs: 30 });
    const discord = new FakeChannel(true);
    const db = new Map<string, string>();
    const keys: string[] = [];
    const out = await s.lease.sendOnce(outgoing("reply-42", db, async ({ idempotencyKey }) => {
      keys.push(idempotencyKey);
      discord.post(idempotencyKey, "hello");
      await new Promise(() => {}); // delivered, then the answer never comes
    }));
    expect(out.outcome).toBe("uncertain");
    expect(db.get("reply-42")).toBe("uncertain");
    expect(keys).toEqual(["reply-42"]);
    expect(s.alarms.some((a) => a.kind === "uncertain_send" && a.id === "reply-42")).toBe(true);
    // Change of primary: a planned switch to the Mac, which gets a copy of the DB.
    expect((await s.lease.handOver("mac")).ok).toBe(true);
    const adopted = await adoptTransfer({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac" });
    if (!adopted.ok) throw new Error(adopted.reason);
    const macLease = await adopted.transfer.finish({});
    expect(macLease?.isPrimary()).toBe(true);
    const rows = [...db].map(([id, state]) => ({ id, state }));
    const review = sendsToReview(rows);
    expect(review.map((r) => r.id)).toEqual(["reply-42"]);
    const toResend = rows.filter((r) => !review.includes(r));
    expect(toResend).toEqual([]);
    expect(discord.delivered).toHaveLength(1);
  });
});

describe("MACHINE-26 ordine: riga «in invio» → lettura su R2 → invio", () => {
  test("the row is in the DB before the store is read, and the store is read before the send", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    s.view.events.length = 0;
    const db = new Map<string, string>();
    const out = await s.lease.sendOnce(outgoing("m1", db, async () => {
      if (db.get("m1") !== "sending") throw new Error("sent without its row");
      s.view.events.push("send");
    }, s.view.events));
    expect(out.outcome).toBe("sent");
    expect(s.view.events).toEqual(["row", "r2_read", "send"]);
    expect(db.get("m1")).toBe("sent");
  });
});

describe("MACHINE-26 rischio accettato: pausa dall'host fra lettura e invio", () => {
  test("at most one duplicate, and Discord drops it by nonce", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    const discord = new FakeChannel(true);
    const serverDb = new Map<string, string>();
    const macDb = new Map<string, string>(); // restored from a replica that missed the "sending" row
    let macOutcome = "";
    s.view.afterRead = async () => {
      // The host pauses the VM right after the read: the Mac claims and sends the same logical message.
      const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
      if (!claim.ok) throw new Error(claim.reason);
      const macLease = (await claim.transfer.finish({}))!;
      macOutcome = (await macLease.sendOnce(outgoing("reply-7", macDb, async ({ idempotencyKey }) => discord.post(idempotencyKey, "hi")))).outcome;
    };
    const out = await s.lease.sendOnce(outgoing("reply-7", serverDb, async ({ idempotencyKey }) => discord.post(idempotencyKey, "hi")));
    expect(macOutcome).toBe("sent");
    expect(out.outcome).toBe("sent");
    expect(discord.attempts).toBe(2);
    expect(discord.delivered).toHaveLength(1);
  });
});

describe("MACHINE-26 lettura lenta che si sovrappone a un rinnovo", () => {
  test("a confirm read served before the holder's own renewal and answered after it does not retire the holder", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    await runFor(55_000, [server], [s.lease]);
    const before = bucket.object!.etag;
    // The read is served now; while its answer travels, the 60 s renewal lands.
    s.view.afterRead = async () => { server.run(5_000); await s.lease.tick(); };
    let cronRan = false;
    const cron = await s.lease.runCron(() => { cronRan = true; });
    expect(bucket.object!.etag).not.toBe(before);
    expect(cron).toEqual({ ran: false, reason: "not_confirmed_on_store" });
    expect(cronRan).toBe(false);
    expect(s.retired).toEqual([]);
    await runFor(15 * 60_000, [server], [s.lease]);
    expect(s.lease.status().phase).toBe("holding");
    expect(s.lease.isPrimary()).toBe(true);
    expect((await s.lease.runCron(() => { cronRan = true; })).ran).toBe(true);
  });
});

describe("MACHINE-26 R2 lento per il server", () => {
  /** Writes fail except the fourth one after boot; reads answer. */
  async function slowStore() {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    let writes = 0;
    s.view.mode = (op) => (op === "write" ? (++writes === 4 ? "ok" : "down") : "ok");
    return { bucket, server, mac, s };
  }

  test("alarm after 2 failed renewals in a row, then it stops renewing below half a window, writes 'dimesso' and the ETag stays still", async () => {
    const { bucket, server, mac, s } = await slowStore();
    let resignedAt = -1;
    let elapsed = 0;
    await runFor(15 * 60_000, [server], [s.lease], TICK_MS, () => {
      elapsed += TICK_MS;
      if (resignedAt < 0 && s.lease.status().phase === "resigned") resignedAt = elapsed;
    });
    const failing = s.alarms.filter((a) => a.kind === "renewals_failing");
    expect(failing.length).toBeGreaterThanOrEqual(1);
    expect(failing[0]).toMatchObject({ failures: 2 });
    expect(failing[0]!.message).toContain(MANUAL_WAY_OUT);
    expect(resignedAt).toBeGreaterThan(0);
    const resigned = s.alarms.find((a) => a.kind === "resigned");
    expect(resigned?.message).toContain("bun run primary claim --force");
    expect(s.view.writes.some((w) => w.lease.state === "dimesso")).toBe(true);
    // The the resigned state write failed, and the ETag did not move: a claim goes through.
    const etag = bucket.object!.etag;
    const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    expect(claim.ok).toBe(true);
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "mac", state: "in_corso" });
    expect(etag).not.toBe(bucket.object!.etag);
  });
});

describe("MACHINE-26 R2 lento, Mac spento, R2 torna", () => {
  async function resignedServer() {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    s.view.mode = (op) => (op === "write" ? "down" : "ok");
    await runFor(10 * 60_000, [server], [s.lease]);
    expect(s.lease.status().phase).toBe("resigned");
    return { bucket, server, s };
  }

  test("after a whole window of a healthy store the server resumes at epoch N+1 with If-Match on the last ETag it saw", async () => {
    const { bucket, server, s } = await resignedServer();
    const lastSeen = bucket.object!.etag;
    s.view.mode = "ok";
    await runFor(WINDOW_MS + 30_000, [server], [s.lease]);
    expect(s.lease.isPrimary()).toBe(true);
    expect(s.lease.status().epoch).toBe(4);
    const resume = s.view.writes.find((w) => w.outcome === "written" && w.lease.epoch === 4)!;
    expect(resume.condition).toEqual({ ifMatch: lastSeen });
    expect(s.alarms.some((a) => a.kind === "resumed")).toBe(true);
  });

  test("writes that land on the store but answer after the timeout: once the store is healthy for a window the server is the primary again", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    s.view.mode = (op) => (op === "write" ? "slow" : "ok");
    for (let t = 0; t < 15 * 60_000 && s.lease.status().phase === "holding"; t += TICK_MS) {
      server.run(TICK_MS);
      await s.lease.tick();
    }
    expect(s.lease.status().phase).toBe("resigned");
    // A renewal landed after its deadline moved the ETag, so the resigned state went out on the
    // old one: the server now knows an ETag the store no longer has, yet the object is still ours.
    expect(bucket.object!.lease).toMatchObject({ machineId: "server", epoch: 3 });
    expect(s.view.writes.some((w) => w.outcome === "written" && w.lease.state === "fatto" && w.lease.seq > 1)).toBe(true);
    s.view.mode = "ok";
    await runFor(WINDOW_MS + 30_000, [server], [s.lease]);
    expect(s.retired).toEqual([]);
    expect(s.lease.isPrimary()).toBe(true);
    expect(s.lease.status().epoch).toBe(4);
  });

  test("a take-over that lands but answers after the timeout makes the server the primary, not retired", async () => {
    const { bucket, server, s } = await resignedServer();
    s.view.mode = (op) => (op === "write" ? "slow" : "ok");
    for (let t = 0; t < 2 * WINDOW_MS && !s.view.writes.some((w) => w.lease.epoch === 4); t += TICK_MS) {
      server.run(TICK_MS);
      await s.lease.tick();
    }
    expect(bucket.object!.lease).toMatchObject({ machineId: "server", epoch: 4, state: "fatto" });
    s.view.mode = "ok";
    await runFor(30_000, [server], [s.lease]);
    expect(s.retired).toEqual([]);
    expect(s.lease.status()).toMatchObject({ phase: "holding", epoch: 4 });
    expect(s.lease.isPrimary()).toBe(true);
  });

  test("a store that comes and goes never brings the resigned server back", async () => {
    const { server, s } = await resignedServer();
    let reads = 0;
    s.view.mode = (op) => (op === "read" && ++reads % 20 === 0 ? "down" : "ok");
    await runFor(30 * 60_000, [server], [s.lease]);
    expect(s.lease.status().phase).toBe("resigned");
    expect(s.lease.isPrimary()).toBe(false);
  });

  test("an ETag that moved keeps it retired", async () => {
    const { bucket, server, s } = await resignedServer();
    s.view.mode = "ok";
    bucket.put({ epoch: 4, machineId: "mac", state: "fatto", seq: 9 });
    await runFor(WINDOW_MS + 30_000, [server], [s.lease]);
    expect(s.lease.status().phase).toBe("retired");
    expect(s.lease.isPrimary()).toBe(false);
  });
});

describe("MACHINE-26 claim avvenuto mentre R2 era muto per il server", () => {
  test("the server stopped at the end of its lease, and when the store comes back it finds N+1 and retires", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    s.view.mode = "down";
    const claim = await claimPrimaryLease({
      store: bucket.view(mac), clocks: mac.clocks, machineId: "mac",
      sleep: async (ms) => { server.run(ms); mac.run(ms); await s.lease.tick(); },
    });
    expect(claim.ok).toBe(true);
    expect(s.lease.isPrimary()).toBe(false);
    if (claim.ok) await claim.transfer.finish({});
    s.view.mode = "ok";
    await runFor(60_000, [server, mac], [s.lease]);
    expect(s.lease.status().phase).toBe("retired");
    expect(s.retired.at(-1)).toMatchObject({ epoch: 4, machineId: "mac" });
  });
});

describe("MACHINE-26 passaggio o claim che si interrompe a metà", () => {
  test("a done state that lands on the store but answers after the timeout still makes the claimer the primary", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    await bootHolder(bucket, server); // then the server dies: no more ticks
    const view = bucket.view(mac);
    const claim = await claimPrimaryLease({ store: view, clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    if (!claim.ok) throw new Error("claim failed");
    view.mode = (op) => (op === "write" ? "slow" : "ok");
    const holder = await claim.transfer.finish({});
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "mac", state: "fatto" });
    expect(holder).not.toBeNull();
    view.mode = "ok";
    await runFor(15 * 60_000, [mac], [holder!]);
    expect(holder!.status()).toMatchObject({ phase: "holding", epoch: 4 });
    expect(holder!.isPrimary()).toBe(true);
  });

  test("a finish retried after a null adopts the done state from the mark of the first unanswered send, not of the retry", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    await bootHolder(bucket, server);
    const view = bucket.view(mac);
    const claim = await claimPrimaryLease({ store: view, clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    if (!claim.ok) throw new Error("claim failed");
    let reads = 0;
    // Every write lands but answers late; the first read after it fails, the second works.
    view.mode = (op) => (op === "write" ? "slow" : reads++ === 0 ? "down" : "ok");
    const firstSend = mac.boot;
    expect(await claim.transfer.finish({})).toBeNull();
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "mac", state: "fatto" });
    mac.run(20_000);
    const holder = await claim.transfer.finish({});
    expect(holder).not.toBeNull();
    // From the first send the lease has run 2 store timeouts + 20 s: the retry's own mark would hide them.
    expect(holder!.status().remainingMs).toBeLessThanOrEqual(LEASE_MS - (mac.boot - firstSend));
  });

  test("a done state adopted after a late answer is dated from the send, not from the read that found it", async () => {
    const { bucket, mac } = serverAtEpoch3();
    const view = bucket.view(mac);
    const claim = await claimPrimaryLease({ store: view, clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    if (!claim.ok) throw new Error("claim failed");
    // A done state that lands, answers late, and is found by the read after it.
    view.mode = (op) => (op === "write" ? "slow" : "ok");
    const doneSent = mac.boot;
    const holder = await claim.transfer.finish({});
    expect(holder).not.toBeNull();
    expect(holder!.status().remainingMs).toBeLessThanOrEqual(LEASE_MS - (mac.boot - doneSent));
  });

  test("after a late answer, a body that differs only in seq is not adopted", async () => {
    const { bucket, mac } = serverAtEpoch3();
    const view = bucket.view(mac);
    const claim = await claimPrimaryLease({ store: view, clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    if (!claim.ok) throw new Error("claim failed");
    const seq = bucket.object!.lease.seq;
    // Our write never lands; somebody else leaves our done state with another seq.
    view.beforeWrite = async () => { bucket.put({ epoch: 4, machineId: "mac", state: "fatto", seq: seq + 2 }); };
    view.mode = (op) => (op === "write" ? "down" : "ok");
    expect(await claim.transfer.finish({})).toBeNull();
  });

  test("the claimer renews 'in_corso' with If-Match while it restores, never writes the DB before 'fatto'", async () => {
    const { bucket, mac } = serverAtEpoch3();
    const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    if (!claim.ok) throw new Error(claim.reason);
    const t = claim.transfer;
    expect(t.mayWriteDb()).toBe(false);
    const first = bucket.object!.etag;
    mac.run(60_000);
    expect(await t.renew()).toBe(true);
    expect(bucket.object!.etag).not.toBe(first);
    expect(bucket.object!.lease.state).toBe("in_corso");
    const holder = await t.finish({});
    expect(holder?.isPrimary()).toBe(true);
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "mac", state: "fatto" });
  });

  test("an 'in_corso' still for lease + margin: the epoch-N primary resumes with If-Match, the stalled receiver cannot finish", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    expect((await s.lease.handOver("mac")).ok).toBe(true);
    expect(s.lease.isPrimary()).toBe(false);
    const adopted = await adoptTransfer({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac" });
    if (!adopted.ok) throw new Error(adopted.reason);
    // The Mac dies in the middle of its restore.
    await runFor(WINDOW_MS + 30_000, [server], [s.lease]);
    expect(s.lease.isPrimary()).toBe(true);
    expect(s.lease.status().epoch).toBe(5);
    expect(await adopted.transfer.finish({})).toBeNull();
  });

  test("a receiver that keeps renewing is never overtaken", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    await s.lease.handOver("mac");
    const adopted = await adoptTransfer({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac" });
    if (!adopted.ok) throw new Error(adopted.reason);
    let since = 0;
    await runFor(15 * 60_000, [server, mac], [s.lease], TICK_MS, () => {
      since += TICK_MS;
      if (since >= 60_000) { since = 0; void adopted.transfer.renew(); }
    });
    expect(s.lease.isPrimary()).toBe(false);
    expect(bucket.object!.lease).toMatchObject({ machineId: "mac", state: "in_corso" });
  });
});

describe("MACHINE-26 due claim insieme", () => {
  test("only one wins on the same ETag; the other stops without a transfer", async () => {
    const { bucket } = serverAtEpoch3();
    const mac = new FakeMachine("mac");
    const pc = new FakeMachine("linux-node");
    const viewA = bucket.view(mac);
    const viewB = bucket.view(pc);
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const barrier = async () => { if (++arrived === 2) open(); await gate; };
    viewA.beforeWrite = barrier;
    viewB.beforeWrite = barrier;
    const [a, b] = await Promise.all([
      claimPrimaryLease({ store: viewA, clocks: mac.clocks, machineId: "mac", sleep: async () => {} }, { force: true }),
      claimPrimaryLease({ store: viewB, clocks: pc.clocks, machineId: "linux-node", sleep: async () => {} }, { force: true }),
    ]);
    const outcomes = [a, b].map((o) => (o.ok ? "won" : o.reason)).sort();
    expect(outcomes).toEqual(["lost_race", "won"]);
    expect(bucket.object!.lease.epoch).toBe(4);
  });
});

describe("MACHINE-26 R2 muto all'avvio", () => {
  test("no write by itself: retries with backoff, one alarm, and 'write anyway' only by hand", async () => {
    const { bucket, server } = serverAtEpoch3();
    const h = makeLease(bucket, server);
    h.view.mode = "down";
    startLeaseBootHold({ role: { state: () => ({ epoch: 3, primaryMachineId: "server" }), epoch: () => 3 } as never, onChange: () => {}, onReleasedByHand: () => h.lease.writeAnyway() });
    await h.lease.tick();
    await runFor(3 * 60_000, [server], [h.lease], 500);
    const gaps = h.view.reads.slice(1).map((t, i) => t - h.view.reads[i]!);
    expect(gaps.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
    expect(gaps.every((g, i) => i === 0 || g >= gaps[i - 1]!)).toBe(true);
    expect(h.view.writes).toHaveLength(0);
    expect(h.alarms.filter((a) => a.kind === "unreachable_at_boot")).toHaveLength(1);
    expect(h.lease.isPrimary()).toBe(false);
    expect(isBootHoldActive()).toBe(true);
    // A person presses "write anyway".
    expect(releaseBootHoldByHand()).toBe(true);
    expect(isBootHoldActive()).toBe(false);
    expect(h.lease.isPrimary()).toBe(true);
    expect(h.lease.checkEffect("db_write").ok).toBe(true);
    expect(h.lease.checkEffect("send").ok).toBe(false);
    // The store comes back: the lease is renewed and the override ends.
    h.view.mode = "ok";
    await runFor(2 * 60_000, [server], [h.lease], 1_000);
    expect(h.lease.status()).toMatchObject({ phase: "holding", override: false });
  });

  test("a missing object is never created by the server: only by hand, with If-None-Match", async () => {
    const bucket = new FakeBucket();
    const server = new FakeMachine("server");
    const h = makeLease(bucket, server);
    await runFor(60_000, [server], [h.lease], 1_000);
    expect(h.view.writes).toHaveLength(0);
    expect(h.alarms.filter((a) => a.kind === "missing_object")).toHaveLength(1);
    expect(await initializeLease(h.view, "server", 0)).toMatchObject({ kind: "written" });
    expect(await initializeLease(h.view, "intruder", 0)).toEqual({ kind: "conflict" });
    await runFor(60_000, [server], [h.lease], 1_000);
    expect(h.lease.isPrimary()).toBe(true);
  });
});

describe("MACHINE-26 canali e cron", () => {
  test("without a valid lease: no WhatsApp device, no Discord answer, no cron with host principale", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    const starting = makeLease(bucket, mac); // the object names the server
    await starting.lease.tick();
    const silent = makeLease(bucket, new FakeMachine("server"));
    silent.view.mode = "down";
    await silent.lease.tick();
    for (const h of [starting, silent]) {
      expect(h.lease.mayRunChannels()).toBe(false);
      let ran = false;
      expect((await h.lease.runCron(() => { ran = true; })).ran).toBe(false);
      expect(ran).toBe(false);
      const out = await h.lease.sendOnce(outgoing("m", new Map(), async () => { throw new Error("must not send"); }));
      expect(out).toMatchObject({ outcome: "refused", rowWritten: false });
    }
    const s = await bootHolder(bucket, server);
    expect(s.lease.mayRunChannels()).toBe(true);
    expect((await s.lease.runCron(() => {})).ran).toBe(true);
  });
});

// --- Settings, store, clocks -------------------------------------------------------
