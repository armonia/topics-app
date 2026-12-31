/**
 * What a chat gets when the process that hosts the turns (the AI broker) is
 * gone or stuck. Killed: the next message starts a new one, nobody restarts
 * anything. Stuck (alive, answering nothing): the turn fails and says which
 * process to end; once it is ended the same server answers again.
 *
 * Real pieces: the broker daemon on its own socket, killed and frozen with
 * signals, the turn host, `NativeProvider`. Only the model is fake, and the
 * client's waits are shortened (about 90 s in production).
 *
 * @covers CCLI-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { stopOwnAiBridges, testBridgeSocket } from "../../../scripts/stray-ai-bridges";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import type { StreamHandler } from "../types";

const home = mkdtempSync(join(tmpdir(), "broker-down-"));
const settings: Record<string, string | undefined> = {
  TOPICS_AI_BRIDGE_SOCKET: testBridgeSocket("broker-down"),
  TOPICS_DATA_DIR: home, HOME: home, TOPICS_AI_BRIDGE: "1", TOPICS_CREDENTIALS_KEYCHAIN: "0",
  TOPICS_NATIVE_DETACHED: undefined, ANTHROPIC_BASE_URL: undefined,
  TOPICS_AI_BRIDGE_ACK_MS: "300", TOPICS_AI_BRIDGE_SPAWN_ACK_MS: "1500", TOPICS_AI_BRIDGE_MAX_ACK_MS: "1500",
};
const previousEnv = Object.fromEntries(Object.keys(settings).map((k) => [k, process.env[k]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
setEnv(settings);

const { getAiBridgeClient, __resetAiBridgeClientForTests } = await import("../../../scripts/lib/bridge/ai-bridge-client");
const { NativeProvider } = await import("./provider");

let fake: FakeAnthropic;
let undoFake: () => void;
let provider: InstanceType<typeof NativeProvider>;
let frozen: number | null = null;

beforeAll(async () => {
  fake = await startFakeAnthropic({ ok: [{ text: "ok" }] });
  undoFake = installFakeAnthropic(home, fake.baseUrl);
  provider = new NativeProvider({ type: "native", defaultWorkspace: home, model: "claude-sonnet-5-5" });
});

afterAll(async () => {
  if (frozen) { try { process.kill(frozen, "SIGKILL"); } catch { /* gone */ } }
  provider?.stop();
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  undoFake?.();
  await fake?.close();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* gone */ }
  setEnv(previousEnv);
});

/** One message to the chat; how it ended, in the handler's words. */
async function send(): Promise<string> {
  let end = "nothing";
  const handler: StreamHandler = {
    onTextDelta: () => {}, onToolStart: () => {}, onToolResult: () => {},
    onDone: () => { end = "done"; }, onError: (e) => { end = `error: ${e}`; }, onAborted: () => { end = "aborted"; },
  };
  await provider.sendChat("topic:broker-down", "SCEN:ok", handler);
  return end;
}

const daemonPid = async (): Promise<number> => {
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    const pid = (getAiBridgeClient() as unknown as { connectedDaemonPid: number | null }).connectedDaemonPid;
    if (pid) return pid;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the broker never said its pid");
};

describe("the process that hosts the turns is gone or stuck", () => {
  test("killed: the next message runs on a new one, with no restart", async () => {
    expect(await send()).toBe("done");
    const first = await daemonPid();
    process.kill(first, "SIGKILL");
    expect(await send()).toBe("done");
    expect(await daemonPid()).not.toBe(first);
  }, 60_000);

  test("something accepts on the broker's address and never answers: the turn says so, within the limit", async () => {
    const own = process.env.TOPICS_AI_BRIDGE_SOCKET;
    const mute = testBridgeSocket("broker-mute");
    const server = createServer(() => { /* accepts, says nothing */ });
    await new Promise<void>((r) => server.listen(mute, r));
    process.env.TOPICS_AI_BRIDGE_SOCKET = mute;
    __resetAiBridgeClientForTests();
    try {
      const end = await send();
      expect(end).toStartWith("error: The turn could not start");
      expect(end).toContain('"ai-bridge"');
    } finally {
      process.env.TOPICS_AI_BRIDGE_SOCKET = own;
      __resetAiBridgeClientForTests();
      server.close();
    }
  }, 60_000);

  test("turned off with TOPICS_AI_BRIDGE=0: the turn and the side calls say so, and no broker is started", async () => {
    process.env.TOPICS_AI_BRIDGE = "0";
    __resetAiBridgeClientForTests();
    const asked = fake.requests.length;
    try {
      expect(await send()).toContain("TOPICS_AI_BRIDGE=0");
      await expect(provider.complete([{ role: "user", content: "SCEN:ok title" }], { purpose: "card-title" })).rejects.toThrow("TOPICS_AI_BRIDGE=0");
      await expect(getAiBridgeClient().list()).rejects.toThrow("TOPICS_AI_BRIDGE=0");
    } finally {
      process.env.TOPICS_AI_BRIDGE = "1";
      __resetAiBridgeClientForTests();
    }
    expect(fake.requests.length).toBe(asked);
  }, 30_000);

  // Windows cannot freeze a process from outside with a signal: the mute broker above stands for it there.
  test.skipIf(process.platform === "win32")("stuck: the turn says so and names what to end; once ended, the same server answers", async () => {
    expect(await send()).toBe("done");
    frozen = await daemonPid();
    process.kill(frozen, "SIGSTOP");
    const end = await send();
    expect(end).toStartWith("error: The turn could not start");
    expect(end).toContain('"ai-bridge"');
    expect(end).toContain("Restarting the server does not replace it");
    process.kill(frozen, "SIGKILL");
    expect(await send()).toBe("done");
    expect(await daemonPid()).not.toBe(frozen);
  }, 60_000);
});
