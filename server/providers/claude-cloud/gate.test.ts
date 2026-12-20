/** @covers KANBAN-CLOUD-RECHECK-01 */
import { describe, expect, it } from "bun:test";
import { createCloudGate, LOCKED_BACKOFF_MS } from "./gate";

describe("cloud gate: credentials re-read while the cloud is off", () => {
  it("first read fails, the next beat succeeds: the cloud turns on without a restart", () => {
    const answers = [{ present: false, locked: true }, { present: true, locked: false }];
    let t = 0;
    const gate = createCloudGate({ read: () => answers.shift()!, quiet: () => false, now: () => t });
    let rows = 0;
    gate.onEnabled(() => { rows++; });
    expect(gate.enabled()).toBe(false);
    t += LOCKED_BACKOFF_MS;
    expect(gate.recheck()).toBe(true);
    expect(gate.enabled()).toBe(true);
    expect(rows).toBe(1);
  });

  it("a read that always fails costs one call per beat, none within a minute of a locked answer", () => {
    let calls = 0;
    let t = 0;
    const gate = createCloudGate({ read: () => { calls++; return { present: false, locked: true }; }, quiet: () => false, now: () => t });
    expect(calls).toBe(1);
    t += 30_000;
    gate.recheck();
    expect(calls).toBe(1);
    t += 30_000;
    gate.recheck();
    expect(calls).toBe(2);
  });

  it("not locked (login absent): exactly one read per beat", () => {
    let calls = 0;
    const gate = createCloudGate({ read: () => { calls++; return { present: false, locked: false }; }, quiet: () => false });
    gate.recheck(); gate.recheck();
    expect(calls).toBe(3);
  });

  it("once on it stays on and reads no more; quiet mode never turns it on", () => {
    let calls = 0;
    const on = createCloudGate({ read: () => { calls++; return { present: true, locked: false }; }, quiet: () => false });
    on.recheck(); on.recheck();
    expect(calls).toBe(1);
    const q = createCloudGate({ read: () => ({ present: true, locked: false }), quiet: () => true });
    expect(q.recheck()).toBe(false);
  });
});

describe("cloud probe: locked Keychain", () => {
  it("never spawns `security` while the Keychain is locked", async () => {
    const { cloudCredentialsProbe } = await import("./keychain-boot-probe");
    const spawn = Bun.spawnSync;
    let spawned = 0;
    (Bun as { spawnSync: unknown }).spawnSync = (...a: unknown[]) => { spawned++; return (spawn as (...x: unknown[]) => unknown)(...a); };
    try {
      const was = process.platform;
      Object.defineProperty(process, "platform", { value: "darwin" });
      try {
        expect(cloudCredentialsProbe(() => false)).toEqual({ present: false, locked: false });
      } finally { Object.defineProperty(process, "platform", { value: was }); }
    } finally { (Bun as { spawnSync: unknown }).spawnSync = spawn; }
    expect(spawned).toBe(0);
  });
});
