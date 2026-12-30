/** @covers KANBAN-164 */
import { describe, expect, test } from "bun:test";
import { heavyLabel, isHeavyCommand, simulatorBootTarget } from "../lib/heavy-command";
import { createHeavySlotBroker } from "./heavy-slot";
import { createSimulatorBootWatch, parseElapsed, parseSimulatorRows, type SimulatorRow } from "./simulator-boot";

const AGENT = "11111111-2222-3333-4444-555555555555";
const PERSON = "99999999-8888-7777-6666-555555555555";
const sim = (pid: number, udid: string, ageSec: number): SimulatorRow => ({
  pid, ppid: 1, cpuPct: 5, ageSec,
  command: `launchd_sim /x/Library/Developer/CoreSimulator/Devices/${udid}/data/var/run/launchd_bootstrap.plist`,
});
const child = (pid: number, ppid: number, cpuPct: number): SimulatorRow => ({ pid, ppid, cpuPct, ageSec: 1, command: "SpringBoard" });

function machine() {
  const clock = { t: 0 };
  const table: SimulatorRow[] = [];
  const lowered: number[] = [];
  const watch = createSimulatorBootWatch({
    now: () => clock.t,
    rows: async () => table,
    udidsNamed: async (name) => (name === "my phone" ? [AGENT] : []),
    background: (pid) => lowered.push(pid),
    every: () => () => {},
  });
  const broker = createHeavySlotBroker({
    now: () => clock.t,
    alive: () => true,
    pressure: () => ({ availableMemGB: 64, cpuPct: 10, loadPerCore: 1.25 }),
    simulators: watch,
  }, { maxSlots: 4 });
  const look = async (seconds = 1) => { clock.t += seconds * 1000; await watch.tick(); };
  return { clock, table, lowered, watch, broker, look };
}

const boot = (device: string) => heavyLabel(`xcrun simctl boot "${device}"`);

describe("a simulator booted by an agent", () => {
  test("its boot is heavy work, and names the device", () => {
    expect(isHeavyCommand("cd app && xcrun simctl boot 'my phone'")).toBe(true);
    expect(isHeavyCommand(`xcrun simctl bootstatus ${AGENT} -b`)).toBe(true);
    expect(isHeavyCommand("xcrun simctl list devices")).toBe(false);
    expect(isHeavyCommand(`xcrun simctl bootstatus ${AGENT}`)).toBe(false);
    expect(simulatorBootTarget(`xcrun simctl boot "$UDID"`)).toBe("*");
    expect(simulatorBootTarget(heavyLabel(`cd ${"a/".repeat(60)} && xcrun simctl boot 'my phone'`))).toBe("my phone");
  });

  test("it goes to the background with its children, the person's simulators do not", async () => {
    const m = machine();
    m.table.push(sim(10, PERSON, 3600), child(11, 10, 50));
    expect(m.broker.request({ label: boot("my phone") }).state).toBe("granted");
    m.table.push(sim(20, AGENT, 0), child(21, 20, 400), child(22, 21, 50), sim(30, PERSON, 0));
    await m.look();
    expect(m.lowered.sort()).toEqual([20, 21, 22]);
    m.table.push(child(23, 20, 10));
    await m.look();
    expect(m.lowered.sort()).toEqual([20, 21, 22, 23]);
  });

  test("a device already on is left alone", async () => {
    const m = machine();
    m.table.push(sim(20, AGENT, 3600));
    m.broker.request({ label: boot("my phone") });
    await m.look();
    expect(m.lowered).toEqual([]);
  });

  test("one boots at a time, its place outlives the command, and the rest of the line passes", async () => {
    const m = machine();
    const first = m.broker.request({ label: boot(AGENT) });
    m.table.push(sim(20, AGENT, 0), child(21, 20, 400));
    await m.look();
    m.broker.release(first.id);
    const second = m.broker.request({ label: boot(PERSON) });
    expect(second).toMatchObject({ state: "waiting", reason: "another simulator is booting" });
    expect(m.broker.request({ label: "cargo test" }).state).toBe("granted");
    expect(m.broker.status().held.map((l) => l.label)).toContain(boot(AGENT));
    m.table[1]!.cpuPct = 3;
    await m.look();
    await m.look();
    expect(m.broker.request({ label: boot(PERSON), id: second.id }).state).toBe("granted");
  });

  test("a boot that gave up waiting is still followed", async () => {
    const m = machine();
    m.broker.request({ label: boot(PERSON) });
    const waiting = m.broker.request({ label: boot("my phone") });
    m.broker.release(waiting.id);
    m.table.push(sim(20, AGENT, 0));
    await m.look();
    expect(m.lowered).toEqual([20]);
  });

  test("a boot that brings no simulator gives the place back", async () => {
    const m = machine();
    const lease = m.broker.request({ label: boot("my phone") });
    m.broker.release(lease.id);
    await m.look(11);
    expect(m.broker.status().held).toEqual([]);
  });

  test("the process table is read", () => {
    expect([parseElapsed("00:07"), parseElapsed("01:00:02"), parseElapsed("2-00:00:01")]).toEqual([7, 3602, 172_801]);
    expect(parseSimulatorRows("  7     1  12,5 00:03 launchd_sim /x\n")).toEqual([{ pid: 7, ppid: 1, cpuPct: 12.5, ageSec: 3, command: "launchd_sim /x" }]);
  });
});
