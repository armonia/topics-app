/**
 * MACHINE-26 (track T23): how the boot wires the primary lease to the role
 * (`wirePrimaryLease`). A real role (`initPrimaryRole` on a DB built from the
 * migration, state file in a temporary folder) and a real `PrimaryLease` on a
 * fake bucket; time moves only through `tick()` and `runFor`. A "restart" is a
 * new role read from the same DB and state file, plus a new lease with a new
 * process nonce, wired from the same data folder.
 *
 * @covers MACHINE-26
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrimaryHoldStatus } from "../../shared/primary-hold";
import { fenceInternalWrites, initPrimaryRole, isThisServerPrimary, type PrimaryRole, releaseBootHold } from "../../scripts/lib/db/primary-role";
import { setPrimaryFence } from "./primary-fence";
import { bootHoldStatus, resetBootHold } from "./primary-boot-hold";
import { PrimaryLease, WINDOW_MS } from "./primary-lease";
import { claimPrimaryLease } from "./primary-lease-claim";
import { LEASE_HOLDER_FILE } from "./primary-lease-instance";
import { type LeaseHooks, wirePrimaryLease } from "./primary-lease-wiring";
import { FakeBucket, FakeMachine, type FakeView, runFor, serverAtEpoch3 } from "./primary-lease-test-support";

const migration = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261118110000-primary-state.sql"), "utf-8");
const dirs: string[] = [];
const openDatabases: Database[] = [];
const leases: PrimaryLease[] = [];

afterEach(() => {
  for (const l of leases.splice(0)) l.stop();
  // Back to "no primary chosen", no lease, no hold: the next test file sees the role it expects.
  const blank = new Database(":memory:");
  openDatabases.push(blank);
  blank.exec(migration);
  initPrimaryRole({ db: blank, stateFile: join(tmpdir(), "primary-lease-wiring-none.json"), localMachineId: () => "m-none", log: () => {} });
  setPrimaryFence(null);
  fenceInternalWrites(false);
  resetBootHold();
  releaseBootHold();
  for (const d of openDatabases.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** One data folder and its DB: what survives a restart of the server. */
interface Disk { dir: string; db: Database; stateFile: string; holderFile: string }

function disk(): Disk {
  setPrimaryFence(null);
  fenceInternalWrites(false);
  resetBootHold();
  const dir = mkdtempSync(join(tmpdir(), "primary-lease-wiring-"));
  dirs.push(dir);
  const db = new Database(":memory:");
  openDatabases.push(db);
  db.exec(migration);
  return { dir, db, stateFile: join(dir, "primary-state.json"), holderFile: join(dir, LEASE_HOLDER_FILE) };
}

/** The role a process of `machineId` reads at boot from this disk. */
function bootRole(d: Disk, machineId: string): PrimaryRole {
  return initPrimaryRole({ db: d.db, stateFile: d.stateFile, localMachineId: () => machineId, log: () => {} });
}

interface Wired { role: PrimaryRole; lease: PrimaryLease; view: FakeView; holds: PrimaryHoldStatus[]; hooks: LeaseHooks }

/** One server process: its role read from disk, its lease on the bucket with its own nonce, wired as the boot does. */
async function bootProcess(d: Disk, bucket: FakeBucket, machine: FakeMachine, nonce: string, alive: (pid: number) => boolean = () => false): Promise<Wired> {
  const role = bootRole(d, machine.name);
  const view = bucket.view(machine);
  const holds: PrimaryHoldStatus[] = [];
  let hooks: LeaseHooks | null = null;
  const lease = wirePrimaryLease({
    role, machineId: machine.name, appDataDir: d.dir, onHoldChange: (h) => holds.push(h), log: () => {}, alive,
    createLease: (h) => { hooks = h; return new PrimaryLease({ store: view, clocks: machine.clocks, machineId: machine.name, nonce, ...h }); },
  });
  if (!lease) throw new Error("the lease was not created");
  leases.push(lease);
  return { role, lease, view, holds, hooks: hooks! };
}

/** `start()` fires the first tick without awaiting it: let it land before the test ticks again. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function holderNonce(d: Disk): string | undefined {
  if (!existsSync(d.holderFile)) return undefined;
  return (JSON.parse(readFileSync(d.holderFile, "utf-8")) as { nonce?: string }).nonce;
}

/** The server process with nonce N1 holding the lease at epoch 3, chosen in its role. */
async function serverHolding(): Promise<{ d: Disk; bucket: FakeBucket; server: FakeMachine; mac: FakeMachine; first: Wired }> {
  const { bucket, server, mac } = serverAtEpoch3();
  const d = disk();
  bootRole(d, "server").adopt({ primaryMachineId: "server", epoch: 3 });
  const first = await bootProcess(d, bucket, server, "N1");
  await settle();
  expect(first.lease.status()).toMatchObject({ phase: "holding", epoch: 3 });
  expect(first.role.isPrimary()).toBe(true);
  expect(holderNonce(d)).toBe("N1");
  return { d, bucket, server, mac, first };
}

describe("MACHINE-26 un server non scelto al boot riprende la lease di un trasferimento fermo", () => {
  test("server@3, the Mac claims in_corso@4 and dies, the server restarts: the new process resumes at epoch 5 and is the primary", async () => {
    const { d, bucket, server, mac, first } = await serverHolding();

    // The Mac claims by hand and writes the in-progress state at epoch 4, naming the server's process as the one it took from.
    const claim = await claimPrimaryLease({ store: bucket.view(mac), clocks: mac.clocks, machineId: "mac", nonce: "mac-claimer", sleep: async (ms) => mac.run(ms) }, { force: true });
    if (!claim.ok) throw new Error(claim.reason);
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "mac", state: "in_corso", from: "server", fromNonce: "N1" });
    // The Mac dies in the middle of its restore. The server's next renewal finds the object moved: retired, the role follows.
    await runFor(60_000, [server], [first.lease]);
    expect(first.lease.status().phase).toBe("retired");
    expect(first.role.state()).toMatchObject({ epoch: 4, primaryMachineId: "mac" });
    expect(first.role.isPrimary()).toBe(false);
    expect(JSON.parse(readFileSync(d.stateFile, "utf-8"))).toMatchObject({ epoch: 4, primaryMachineId: "mac" });

    // The server restarts: new process, new nonce, the old pid is gone. Its role names the Mac: not chosen at boot.
    first.lease.stop();
    const second = await bootProcess(d, bucket, server, "N2", () => false);
    expect(second.role.state()).toMatchObject({ epoch: 4, primaryMachineId: "mac" });
    expect(bootHoldStatus().active).toBe(false);
    await settle();
    expect(second.role.isPrimary()).toBe(false);

    await runFor(WINDOW_MS + 30_000, [server], [second.lease]);
    expect(bucket.object!.lease).toMatchObject({ epoch: 5, machineId: "server", state: "fatto", nonce: "N2" });
    expect(second.role.state()).toMatchObject({ epoch: 5, primaryMachineId: "server" });
    expect(second.role.isPrimary()).toBe(true);
    expect(isThisServerPrimary()).toBe(true);
    expect(holderNonce(d)).toBe("N2");
  });
});

describe("MACHINE-26 il ruolo legge la lease che il cablaggio gli attacca", () => {
  test("a chosen server whose lease runs out without a renewal is not the primary, though its role still names it", async () => {
    const { server, first } = await serverHolding();
    expect(isThisServerPrimary()).toBe(true);
    first.view.mode = "down";
    await runFor(WINDOW_MS, [server], [first.lease]);
    expect(first.lease.isPrimary()).toBe(false);
    expect(first.role.state()).toMatchObject({ epoch: 3, primaryMachineId: "server" });
    expect(first.role.isPrimary()).toBe(false);
    expect(isThisServerPrimary()).toBe(false);
  });

  test("another machine that writes the object retires the server: the role follows it and says no", async () => {
    const { bucket, server, first } = await serverHolding();
    bucket.put({ epoch: 4, machineId: "mac", state: "fatto", seq: 9, nonce: "mac-process" });
    await runFor(60_000, [server], [first.lease]);
    expect(first.lease.status().phase).toBe("retired");
    expect(first.role.state()).toMatchObject({ epoch: 4, primaryMachineId: "mac" });
    expect(first.role.isPrimary()).toBe(false);
  });
});

describe("MACHINE-26 un riavvio riprende la propria lease subito", () => {
  test("the new process of the same folder holds at its first tick and records its own nonce", async () => {
    const { d, bucket, server, first } = await serverHolding();
    first.lease.stop();
    const second = await bootProcess(d, bucket, server, "N2", () => false);
    expect(bootHoldStatus().active).toBe(true); // chosen at boot: the wait shows until the lease is renewed
    await settle(); // the first tick only, no window waited
    expect(second.lease.status()).toMatchObject({ phase: "holding", epoch: 3 });
    expect(second.role.isPrimary()).toBe(true);
    expect(bootHoldStatus().active).toBe(false);
    expect(bucket.object!.lease).toMatchObject({ epoch: 3, machineId: "server", nonce: "N2" });
    expect(holderNonce(d)).toBe("N2");
  });

  test("a predecessor still alive is a stranger: the new process does not take its lease", async () => {
    const { d, bucket, server, first } = await serverHolding();
    // The holder file names this very pid; a live predecessor is told apart only by another pid.
    const record = JSON.parse(readFileSync(d.holderFile, "utf-8")) as { nonce: string; pid: number };
    expect(record).toEqual({ nonce: "N1", pid: process.pid });
    first.lease.stop();
    writeFileSync(d.holderFile, JSON.stringify({ nonce: "N1", pid: process.pid + 100_000 }));
    const second = await bootProcess(d, bucket, server, "N2", () => true);
    await settle();
    expect(second.lease.status().phase).toBe("retired");
    expect(second.role.isPrimary()).toBe(false);
    expect(bucket.object!.lease).toMatchObject({ nonce: "N1" });
  });
});

describe("MACHINE-26 l'attesa del boot è solo del server scelto", () => {
  test("a server that is not chosen starts no hold and is not the primary", async () => {
    const bucket = new FakeBucket();
    bucket.put({ epoch: 3, machineId: "mac", state: "fatto", seq: 0, nonce: "mac-process" });
    const server = new FakeMachine("server");
    const d = disk();
    bootRole(d, "server").adopt({ primaryMachineId: "mac", epoch: 3 });
    const w = await bootProcess(d, bucket, server, "N1");
    expect(bootHoldStatus().active).toBe(false);
    expect(w.holds).toEqual([]);
    await settle();
    expect(w.lease.status().phase).toBe("retired");
    expect(w.role.isPrimary()).toBe(false);
    expect(w.role.state()).toMatchObject({ epoch: 3, primaryMachineId: "mac" });
  });

  test("the chosen server holds every write until the lease is acquired, then releases", async () => {
    const { bucket, server } = serverAtEpoch3();
    const d = disk();
    bootRole(d, "server").adopt({ primaryMachineId: "server", epoch: 3 });
    const w = await bootProcess(d, bucket, server, "N1");
    expect(bootHoldStatus().active).toBe(true);
    expect(isThisServerPrimary()).toBe(false);
    await settle();
    expect(bootHoldStatus().active).toBe(false);
    expect(w.holds.map((h) => h.active)).toEqual([true, false]);
    expect(isThisServerPrimary()).toBe(true);
  });
});

describe("MACHINE-26 senza lease il cablaggio non tocca niente", () => {
  test("createLease answering null: no lease, the role as it was, no hold, no holder file", () => {
    const d = disk();
    const role = bootRole(d, "server");
    role.adopt({ primaryMachineId: "server", epoch: 3 });
    let asked = 0;
    const holds: PrimaryHoldStatus[] = [];
    const lease = wirePrimaryLease({
      role, machineId: "server", appDataDir: d.dir, onHoldChange: (h) => holds.push(h), log: () => {},
      createLease: () => { asked++; return null; },
    });
    expect(lease).toBeNull();
    expect(asked).toBe(1);
    expect(role.isPrimary()).toBe(true);
    expect(role.state()).toMatchObject({ epoch: 3, primaryMachineId: "server" });
    expect(isThisServerPrimary()).toBe(true);
    expect(bootHoldStatus().active).toBe(false);
    expect(holds).toEqual([]);
    expect(existsSync(d.holderFile)).toBe(false);
  });
});

describe("MACHINE-27 the cut turns wait for the lease, then are swept at once", () => {
  test("acquiring the lease releases the boot wait first and then asks for an early resume sweep", async () => {
    const { bucket, server } = serverAtEpoch3();
    const d = disk();
    bootRole(d, "server").adopt({ primaryMachineId: "server", epoch: 3 });
    const role = bootRole(d, "server");
    const primaryAtNudge: boolean[] = [];
    const lease = wirePrimaryLease({
      role, machineId: "server", appDataDir: d.dir, onHoldChange: () => {}, log: () => {}, alive: () => false,
      onPrimary: () => primaryAtNudge.push(isThisServerPrimary()),
      createLease: (h) => new PrimaryLease({ store: bucket.view(server), clocks: server.clocks, machineId: "server", nonce: "N1", ...h }),
    });
    if (!lease) throw new Error("the lease was not created");
    leases.push(lease);
    await settle();
    expect(lease.status()).toMatchObject({ phase: "holding", epoch: 3 });
    expect(primaryAtNudge).toEqual([true]);
  });
});
