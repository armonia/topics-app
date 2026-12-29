/**
 * A turn whose spec never reaches its host does not stay "working" for ever.
 *
 * 28/12: four chats sat for three hours with an empty journal and a live host.
 * Real pieces: the broker daemon and the Rust turn host; only the model is fake,
 * and the loss is made at the client, where the line was lost.
 *
 * @covers CCLI-04, CHAT-MUTE-01
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopOwnAiBridges, testBridgeSocket } from "../../../scripts/stray-ai-bridges";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import type { StreamHandler } from "../types";
import type { TurnSpec } from "./turn-spec";

const SOCK = testBridgeSocket("turn-delivery");
const envKeys = ["TOPICS_AI_BRIDGE_SOCKET", "TOPICS_DATA_DIR", "TOPICS_AI_BRIDGE", "HOME", "TOPICS_CREDENTIALS_KEYCHAIN", "TOPICS_NATIVE_DETACHED", "ANTHROPIC_BASE_URL", "TOPICS_TURN_FIRST_BYTE_MS"] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const dataDir = mkdtempSync(join(tmpdir(), "turn-delivery-data-"));
const home = mkdtempSync(join(tmpdir(), "turn-delivery-home-"));
process.env.TOPICS_AI_BRIDGE_SOCKET = SOCK;
process.env.TOPICS_DATA_DIR = dataDir;
process.env.TOPICS_AI_BRIDGE = "1";
process.env.HOME = home;
process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
process.env.TOPICS_TURN_FIRST_BYTE_MS = "400";
delete process.env.TOPICS_NATIVE_DETACHED;
delete process.env.ANTHROPIC_BASE_URL;

const { runDetachedTurn, NEVER_STARTED_MESSAGE } = await import("./detached-turn");
const { __resetAiBridgeClientForTests, getAiBridgeClient } = await import("../../lib/ai-bridge-client");

let fake: FakeAnthropic;
let undoFake: () => void;
let restoreWrite: (() => void) | undefined;

beforeAll(async () => {
  fake = await startFakeAnthropic({
    short: [{ text: "subito" }],
    // Silent for far longer than the delivery watch waits, after `start`.
    slow: [{ textPieces: 2, pieceMs: 2_500 }],
  });
  undoFake = installFakeAnthropic(home, fake.baseUrl);
});

afterEach(() => { restoreWrite?.(); restoreWrite = undefined; });

afterAll(async () => {
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  undoFake?.();
  await fake?.close();
  for (const d of [dataDir, home]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } }
  for (const key of envKeys) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

function spec(sessionKey: string, scen: string): TurnSpec {
  return { v: 1, sessionKey, model: "claude-sonnet-5-5", history: [{ role: "user", content: `SCEN:${scen}` }], tools: [], mcpTools: [], workspace: "", server: { baseUrl: "https://127.0.0.1:1" } };
}

function recorder() {
  const events: string[] = [];
  let text = "";
  const handler: StreamHandler = {
    onTextDelta: (_d, full) => { text = full; },
    onToolStart: () => {},
    onToolResult: () => {},
    onDone: () => { events.push("done"); },
    onError: (e) => { events.push(`error:${e}`); },
    onAborted: () => { events.push("aborted"); },
  };
  return { handler, events, text: () => text };
}

/** Drops the socket with the first spec in its buffer, `times` times: what `socket.destroy()` does to it. */
function loseSpecs(times: number): () => number {
  const client = getAiBridgeClient() as unknown as { write: (id: string, data: string) => void; dropSocket: () => void };
  const write = client.write.bind(client);
  let lost = 0;
  client.write = (id, data) => {
    if (lost < times && data.startsWith('{"v":1')) { lost++; client.dropSocket(); return; }
    write(id, data);
  };
  restoreWrite = () => { client.write = write; };
  return () => lost;
}

describe("a turn whose spec is lost", () => {
  test("the spec dropped with the socket: sent again, and the turn runs", async () => {
    const lost = loseSpecs(1);
    const r = recorder();
    await runDetachedTurn(spec("topic:dv000001", "short"), r.handler, {});
    expect(lost()).toBe(1);
    expect(r.events).toEqual(["done"]);
    expect(r.text()).toBe("subito");
  }, 20_000);

  test("a host that never reads: the turn runs again in a process of its own", async () => {
    const lost = loseSpecs(3);
    const r = recorder();
    let started = 0;
    await runDetachedTurn(spec("topic:dv000002", "short"), r.handler, { onStarted: () => { started++; } });
    expect(lost()).toBe(3);
    expect(r.events).toEqual(["done"]);
    expect(started).toBe(1);
  }, 30_000);

  test("never delivered: the turn is closed with a notice that says so", async () => {
    const mute = join(home, "mute-host.sh");
    writeFileSync(mute, "#!/bin/sh\nexec cat > /dev/null\n");
    chmodSync(mute, 0o755);
    const r = recorder();
    const out = await runDetachedTurn(spec("topic:dv000003", "short"), r.handler, { env: { ...(process.env as Record<string, string>), TOPICS_TURN_HOST_BIN: mute } });
    expect(r.events).toEqual([`error:${NEVER_STARTED_MESSAGE}`]);
    expect(out.terminal).toEqual({ e: "error", msg: NEVER_STARTED_MESSAGE });
    expect((await getAiBridgeClient().list()).some((s) => s.id === "native:topic:dv000003")).toBe(false);
  }, 30_000);

  test("a Stop on a turn nobody has heard from ends it as stopped", async () => {
    loseSpecs(99);
    const r = recorder();
    const stop = new AbortController();
    const running = runDetachedTurn(spec("topic:dv000004", "short"), r.handler, { signal: stop.signal });
    setTimeout(() => stop.abort("user"), 700);
    const out = await running;
    expect(r.events).toEqual(["aborted"]);
    expect(out.terminal?.e).toBe("aborted");
  }, 30_000);

  test("a turn that works in silence is left alone", async () => {
    const r = recorder();
    await runDetachedTurn(spec("topic:dv000005", "slow"), r.handler, {});
    expect(r.events).toEqual(["done"]);
    expect(fake.requests.filter((q) => q.scen === "slow")).toHaveLength(1);
  }, 30_000);
});
