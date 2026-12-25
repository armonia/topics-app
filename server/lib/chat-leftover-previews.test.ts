/** @covers TURN-CEILING-03 */
import { describe, expect, test } from "bun:test";
import { LEFTOVER_IDLE_MS, sweepLeftoverPreviews, type LeftoverDeps, type LeftoverState } from "./chat-leftover-previews";
import { hasVisitor, parseLsofTcp, type TcpTable } from "./tcp-watch";

function rig(over: Partial<LeftoverDeps> = {}) {
  const state = { now: 0, saved: {} as LeftoverState, cpu: 1, connected: false, protected: new Set<number>(), killed: [] as number[], said: [] as string[] };
  const table = (): TcpTable => ({
    listeners: [{ pid: 40, port: 8080 }],
    established: state.connected ? [{ pid: 40, local: 8080, remote: 50000 }] : [],
  });
  const deps: LeftoverDeps = {
    now: () => state.now,
    detached: () => new Map([["topic:a", [40]]]),
    rows: () => [{ pid: 40, ppid: 1, cpuSeconds: state.cpu, command: "node server.mjs" }],
    tcp: async () => table(),
    chatStill: () => true,
    protectedPids: () => state.protected,
    cwdOf: () => "/tmp/site",
    kill: async (pid) => { state.killed.push(pid); },
    say: (_sk, text) => { state.said.push(text); },
    load: () => state.saved,
    save: (s) => { state.saved = s; },
    ...over,
  };
  const later = async (ms: number) => { state.now += ms; await sweepLeftoverPreviews(deps); };
  return { state, later };
}

describe("a preview a stopped chat left behind", () => {
  test("unused for 12 hours it is closed, and the chat is told how to bring it back", async () => {
    const { state, later } = rig();
    await later(0);
    await later(LEFTOVER_IDLE_MS - 1);
    expect(state.killed).toEqual([]);
    await later(1);
    expect(state.killed).toEqual([40]);
    expect(state.said).toHaveLength(1);
    expect(state.said[0]).toContain("8080");
    expect(state.said[0]).toContain("cd '/tmp/site' && node server.mjs");
  });

  for (const [name, spoil] of [
    ["somebody is connected", (s: ReturnType<typeof rig>["state"]) => { s.connected = true; }],
    ["it is using the CPU", (s: ReturnType<typeof rig>["state"]) => { s.cpu += 10_000; }],
    ["it is a declared service", (s: ReturnType<typeof rig>["state"]) => { s.protected.add(40); }],
  ] as const) {
    test(`never closed while ${name}`, async () => {
      const { state, later } = rig();
      await later(0);
      spoil(state);
      await later(LEFTOVER_IDLE_MS);
      expect(state.killed).toEqual([]);
    });
  }

  test("a chat that is still working keeps it", async () => {
    const { state, later } = rig({ chatStill: () => false });
    await later(0);
    await later(LEFTOVER_IDLE_MS);
    expect(state.killed).toEqual([]);
  });

  test("connections that cannot be read close nothing", async () => {
    const { state, later } = rig({ tcp: async () => null });
    await later(0);
    await later(LEFTOVER_IDLE_MS);
    expect(state.killed).toEqual([]);
  });

  test("lsof is read, and this server's own probe is not a visitor", () => {
    const table = parseLsofTcp([
      "p40", "n127.0.0.1:3400", "TST=LISTEN", "n127.0.0.1:3400->127.0.0.1:50000", "TST=ESTABLISHED",
      "p99", "n127.0.0.1:50000->127.0.0.1:3400", "TST=ESTABLISHED",
    ].join("\n"));
    expect(table.listeners).toEqual([{ pid: 40, port: 3400 }]);
    expect(hasVisitor(table, 3400, 99)).toBe(false);
    expect(hasVisitor(table, 3400, 1)).toBe(true);
  });
});
