/** A chat's processes left detached (`nohup`, `&`, `setsid`) stay on its account. @covers USAGE-DETACHED-01 */
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createSessionConsumption, type ConsumptionDeps } from "./session-consumption";
import { readSessionKeys } from "../lib/detached-processes";
import type { AttrRow } from "../lib/session-attribution";

const CHAT = "topic:dddddddd";

function rig(rows: AttrRow[], over: Partial<ConsumptionDeps> = {}): ConsumptionDeps {
  return {
    now: () => 2_000_000,
    table: async () => ({ rows, roots: [], cores: 4 }),
    tasks: () => [], terminals: () => [], cliPids: () => [], nativeCommands: () => [], scriptOwners: () => [], unownedScripts: () => [],
    usageOf: () => null, topicsBySessionKey: () => new Map(), projectName: () => null, remoteMachineName: () => null,
    sessionKeysOf: async () => new Map(),
    ...over,
  };
}
const ownMB = async (svc: ReturnType<typeof createSessionConsumption>) =>
  (await svc.read()).sessions.find((s) => s.key === CHAT)?.ownMB;

describe("detached processes", () => {
  test("an orphan whose environment names the chat is billed to it, with its children", async () => {
    const svc = createSessionConsumption(rig([
      { pid: 500, ppid: 1, memKB: 100 * 1024, cpu: 50, command: "node worker.js" },
      { pid: 501, ppid: 500, memKB: 50 * 1024, cpu: 0, command: "esbuild" },
    ], { sessionKeysOf: async () => new Map([[500, CHAT]]) }));
    expect(await ownMB(svc)).toBe(150);
  });

  test("a process seen under the chat's command stays there once reparented", async () => {
    const rows: AttrRow[] = [
      { pid: 600, ppid: 2, memKB: 1024, cpu: 0, command: "bash -c x" },
      { pid: 601, ppid: 600, memKB: 70 * 1024, cpu: 0, command: "sleep 999" },
    ];
    let commands = [{ sessionKey: CHAT, pid: 600 }];
    let now = 2_000_000;
    const svc = createSessionConsumption(rig(rows, { nativeCommands: () => commands, now: () => now }));
    expect(await ownMB(svc)).toBe(71);
    commands = [];
    rows.splice(0, 2, { pid: 601, ppid: 1, memKB: 70 * 1024, cpu: 0, command: "sleep 999" });
    now += 60_000;
    expect(await ownMB(svc)).toBe(70);
  });

  test.if(process.platform === "linux")("the environment of a real setsid process is read", async () => {
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { TOPICS_SESSION_KEY: CHAT } });
    try {
      await Bun.sleep(100);
      expect((await readSessionKeys([child.pid!])).get(child.pid!)).toBe(CHAT);
    } finally { child.kill(); }
  });
});
