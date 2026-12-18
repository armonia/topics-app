/**
 * MACHINE-26 (track T23): the lease names the process, not only the machine;
 * a send whose row exists never goes again; a retried done state that meets a
 * 412 still adopts what its first send landed; and the resigned and retired
 * holders count their wait on both clocks. Fakes from `primary-lease-test-support.ts`.
 *
 * @covers MACHINE-26
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEASE_MS, WINDOW_MS } from "./primary-lease";
import { claimPrimaryLease, initializeLease } from "./primary-lease-claim";
import { predecessorNonce, recordLeaseHolder } from "./primary-lease-instance";
import {
  bootHolder, FakeBucket, FakeChannel, FakeMachine, type Holder, makeLease, outgoing, runFor, serverAtEpoch3,
} from "./primary-lease-test-support";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("MACHINE-26 due processi della stessa macchina", () => {
  test("a second process of the same machine that boots while the first holds the lease stays out, and the first keeps it", async () => {
    const { bucket, server } = serverAtEpoch3();
    const first = await bootHolder(bucket, server, { nonce: "proc-a" });
    expect(bucket.object!.lease.nonce).toBe("proc-a");
    const second = makeLease(bucket, server, { nonce: "proc-b" });
    await second.lease.tick();
    expect(second.lease.status().phase).toBe("retired");
    expect(second.lease.isPrimary()).toBe(false);
    expect(second.view.writes).toHaveLength(0);
    await runFor(3 * 60_000, [server], [first.lease, second.lease]);
    expect(first.lease.status().phase).toBe("holding");
    expect(first.lease.isPrimary()).toBe(true);
    expect(second.lease.isPrimary()).toBe(false);
    expect(bucket.object!.lease.nonce).toBe("proc-a");
  });

  test("a write of another process of this machine, even one that looks like our next renewal, retires the holder at its next confirm", async () => {
    const { bucket, server } = serverAtEpoch3();
    const first = await bootHolder(bucket, server, { nonce: "proc-a" });
    const held = bucket.object!.lease;
    // The second process writes by hand: same machine, same epoch, the next seq, its own nonce.
    bucket.put({ epoch: held.epoch, machineId: "server", state: "fatto", seq: held.seq + 1, nonce: "proc-b" });
    expect(await first.lease.confirmOnStore()).toBe(false);
    expect(first.lease.status().phase).toBe("retired");
    expect(first.lease.isPrimary()).toBe(false);
    expect(first.retired.at(-1)).toMatchObject({ machineId: "server", nonce: "proc-b" });
  });
});

describe("MACHINE-26 riavvio dello stesso server", () => {
  test("the next process of the same folder takes the lease back in one tick when the predecessor's nonce is handed over; without it, it stays out", async () => {
    const stranger = serverAtEpoch3();
    await bootHolder(stranger.bucket, stranger.server, { nonce: "old" }); // then the process dies
    const without = makeLease(stranger.bucket, stranger.server, { nonce: "new" });
    await without.lease.tick();
    expect(without.lease.isPrimary()).toBe(false);
    expect(without.lease.status().phase).toBe("retired");

    const { bucket, server } = serverAtEpoch3();
    await bootHolder(bucket, server, { nonce: "old" });
    const before = bucket.object!.etag;
    const bootedAt = server.boot;
    const next = makeLease(bucket, server, { nonce: "new", predecessorNonce: "old" });
    await next.lease.tick();
    expect(next.lease.isPrimary()).toBe(true);
    expect(server.boot - bootedAt).toBe(0); // no window waited
    expect(next.view.writes).toHaveLength(1);
    expect(next.view.writes[0]!.condition).toEqual({ ifMatch: before });
    expect(bucket.object!.lease).toMatchObject({ epoch: 3, machineId: "server", nonce: "new" });
    expect(next.acquired).toEqual([3]);
  });

  test("an object without a nonce (created by hand) is adopted at the first boot", async () => {
    const bucket = new FakeBucket();
    const server = new FakeMachine("server");
    const h = makeLease(bucket, server, { nonce: "first" });
    expect(await initializeLease(h.view, "server", 3)).toMatchObject({ kind: "written" });
    expect(bucket.object!.lease.nonce).toBeUndefined();
    await h.lease.tick();
    expect(h.lease.isPrimary()).toBe(true);
    expect(bucket.object!.lease.nonce).toBe("first");
  });

  test("predecessorNonce: a live other pid keeps it null; a dead pid or our own pid gives the nonce; a missing or broken file gives null", () => {
    const dir = mkdtempSync(join(tmpdir(), "lease-holder-"));
    dirs.push(dir);
    const file = join(dir, "holder.json");
    expect(predecessorNonce(file, () => true, 1)).toBeNull();
    recordLeaseHolder(file, "n1", 4242);
    expect(predecessorNonce(file, () => true, 1)).toBeNull();
    expect(predecessorNonce(file, () => false, 1)).toBe("n1");
    expect(predecessorNonce(file, () => true, 4242)).toBe("n1");
    writeFileSync(file, "{nope");
    expect(predecessorNonce(file, () => false, 1)).toBeNull();
    writeFileSync(file, JSON.stringify({ pid: 4242 }));
    expect(predecessorNonce(file, () => false, 1)).toBeNull();
  });

  test("recordLeaseHolder never throws: a folder it cannot write is logged", () => {
    const dir = mkdtempSync(join(tmpdir(), "lease-holder-"));
    dirs.push(dir);
    const notADir = join(dir, "file");
    writeFileSync(notADir, "x");
    const lines: string[] = [];
    expect(() => recordLeaseHolder(join(notADir, "holder.json"), "n1", 1, (l) => lines.push(l))).not.toThrow();
    expect(lines[0]).toContain("could not write");
  });
});

describe("MACHINE-26 un invio con la riga già nel DB non riparte", () => {
  for (const state of ["sending", "sent", "uncertain"]) {
    test(`a row in state '${state}': refused without reading the store or sending`, async () => {
      const { bucket, server } = serverAtEpoch3();
      const s = await bootHolder(bucket, server);
      const reads = s.view.reads.length;
      const channel = new FakeChannel(false);
      const db = new Map([["reply-1", state]]);
      const out = await s.lease.sendOnce(outgoing("reply-1", db, async ({ idempotencyKey }) => channel.post(idempotencyKey, "hi")));
      expect(out).toEqual({ outcome: "refused", reason: "already_recorded", rowWritten: false });
      expect(s.view.reads).toHaveLength(reads);
      expect(channel.attempts).toBe(0);
      expect(db.get("reply-1")).toBe(state);
    });
  }
});

describe("MACHINE-26 stato «fatto» ritentato dopo un 412", () => {
  test("a finish retried after a null meets a 412 and still adopts the done state its first send landed, from that send's mark", async () => {
    const { bucket, server, mac } = serverAtEpoch3();
    await bootHolder(bucket, server); // then the server dies
    const view = bucket.view(mac);
    const claim = await claimPrimaryLease({ store: view, clocks: mac.clocks, machineId: "mac", sleep: async (ms) => mac.run(ms) });
    if (!claim.ok) throw new Error(claim.reason);
    let healthy = false;
    // First finish: the write lands but answers late, the read after it fails. Then the store is healthy.
    view.mode = (op) => (healthy ? "ok" : op === "write" ? "slow" : "down");
    const firstSend = mac.boot;
    expect(await claim.transfer.finish({})).toBeNull();
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "mac", state: "fatto" });
    healthy = true;
    mac.run(20_000);
    const holder = await claim.transfer.finish({});
    // The retry carried If-Match on the ETag before the first send landed: answered in time, with a 412.
    expect(view.writes.at(-1)!.outcome).toBe("conflict");
    expect(holder).not.toBeNull();
    expect(holder!.isPrimary()).toBe(true);
    expect(holder!.status().remainingMs).toBeLessThanOrEqual(LEASE_MS - (mac.boot - firstSend));
  });
});

describe("MACHINE-26 orologi sfasati sotto la tolleranza: il server dimesso o ritirato", () => {
  /** Lets time pass 1 s at a time; halfway the wall clock steps 4.9 s ahead of the clock that counts suspend. */
  async function windowWithWallStep(server: FakeMachine, h: Holder): Promise<void> {
    await runFor(100_000, [server], [h.lease], 1_000);
    server.jumpWall(4_900);
    // Here the window has passed on the wall clock (315.9 s) and not on the other (311 s).
    await runFor(WINDOW_MS - 1_000 - 100_000, [server], [h.lease], 1_000);
  }

  test("resigned: past the window on the larger clock only, it does not resume; once both passed, it resumes", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    s.view.mode = (op) => (op === "write" ? "down" : "ok");
    for (let t = 0; t < 15 * 60_000 && s.lease.status().phase === "holding"; t += 5_000) {
      server.run(5_000);
      await s.lease.tick();
    }
    expect(s.lease.status().phase).toBe("resigned");
    // A failed read ends any healthy streak; the next good one starts it now.
    s.view.mode = "down";
    await s.lease.tick();
    s.view.mode = "ok";
    await s.lease.tick();
    await windowWithWallStep(server, s);
    expect(s.lease.status().phase).toBe("resigned");
    expect(s.lease.isPrimary()).toBe(false);
    await runFor(2_000, [server], [s.lease], 1_000);
    expect(s.lease.isPrimary()).toBe(true);
    expect(s.lease.status().epoch).toBe(4);
  });

  test("retired after a stalled hand-over: past the window on the larger clock only, it does not resume; once both passed, it resumes", async () => {
    const { bucket, server } = serverAtEpoch3();
    const s = await bootHolder(bucket, server);
    expect((await s.lease.handOver("mac")).ok).toBe(true); // the Mac never picks it up
    await s.lease.tick(); // first sight of the still in-progress state
    await windowWithWallStep(server, s);
    expect(s.lease.status().phase).toBe("retired");
    expect(s.lease.isPrimary()).toBe(false);
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "mac", state: "in_corso" });
    await runFor(2_000, [server], [s.lease], 1_000);
    expect(s.lease.isPrimary()).toBe(true);
    expect(s.lease.status().epoch).toBe(5);
  });
});
