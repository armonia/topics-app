/**
 * «Automatic» in the native engine, seen from outside: which model each turn
 * reaches the Messages API with, on whatever server is under contract. The API
 * is a script served by this file; no family is named by version.
 *
 * A server named by `TOPICS_CONTRACT_SERVER_CMD` runs native turns in the turn
 * host, so it needs `native/turn-host` built (`bash scripts/ensure-turn-host.sh`);
 * the default Bun server runs them in its own process here.
 *
 * @covers MSEL-15
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "../e2e/helpers/fake-anthropic-api";
import { startTarget, type Target } from "./target";

/** `n` calls of a tool nobody serves: each is answered with an error, and each counts. */
const calls = (n: number, name = "no_such_tool") => Array.from({ length: n }, () => ({ name, input: {} }));

const SCRIPTS: Record<string, FakeRound[]> = {
  "big-context": [{ text: "read a lot", inputTokens: 70_000 }],
  "at-the-limit": [{ text: "read just enough", inputTokens: 60_000 }],
  "many-tools": [{ tools: calls(15) }],
  "a-few-tools": [{ tools: calls(14) }],
  "sub-agent": [{ tools: calls(1, "spawn_agent") }],
};

/** Bun's own way of running a turn without the turn host; a Rust server has no such mode. */
const IN_PROCESS_TURNS: Record<string, string> = process.env.TOPICS_CONTRACT_SERVER_CMD ? {} : { NODE_ENV: "test", TOPICS_NATIVE_DETACHED: "0" };

let fake: FakeAnthropic;
let target: Target;

beforeAll(async () => {
  fake = await startFakeAnthropic(SCRIPTS);
  target = await startTarget({
    prepareHome: (home) => { installFakeAnthropic(home, fake.baseUrl); },
    env: { ANTHROPIC_BASE_URL: fake.baseUrl, TOPICS_CACHE_KEEPALIVE: "off", ...IN_PROCESS_TURNS },
  });
}, 180_000);

afterAll(async () => {
  await target?.stop();
  await fake?.close();
}, 60_000);

async function send(path: string, body: unknown, method = "POST"): Promise<any> {
  const res = await fetch(target.base + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true);
  return res.json();
}

async function chat(name: string): Promise<{ id: string; sessionKey: string }> {
  return send("/api/topics", { name });
}

async function topic(id: string): Promise<any> {
  const list = (await (await fetch(`${target.base}/api/topics`)).json()) as any;
  return (Array.isArray(list) ? list : list.topics instanceof Array ? list.topics : Object.values(list.topics)).find((t: any) => t.id === id);
}

/** Runs one turn of `scen` and answers the model of every round the engine asked for. */
async function turn(sessionKey: string, scen: string): Promise<string[]> {
  const before = fake.requests.length;
  const res = await fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: `SCEN:${scen}` }] }),
  });
  expect(res.status).toBe(200);
  const stream = await res.text();
  // The engine's own requests carry tools; a one-off completion (a chat title) carries none.
  const rounds = fake.requests.slice(before).filter((r) => r.scen === scen && r.toolNames.length > 0);
  expect(rounds.length, `no request for ${scen}: ${stream.slice(-600)}\n${target.log().slice(-3000)}`).toBeGreaterThan(0);
  return rounds.map((r) => String(r.body.model));
}

const family = (name: "sonnet" | "opus") => new RegExp(`^claude-${name}-`);

for (const [trigger, scen] of [["a context over 60000 tokens", "big-context"], ["15 tool calls", "many-tools"], ["a sub-agent", "sub-agent"]] as const) {
  test(`${trigger} moves the chat up at the next turn, never inside the turn, and for good`, async () => {
    const { id, sessionKey } = await chat(`auto ${scen}`);
    const first = await turn(sessionKey, scen);
    for (const model of first) expect(model).toMatch(family("sonnet"));
    expect((await topic(id)).autoModel).toBeUndefined();

    const [second] = await turn(sessionKey, `${scen}-second`);
    expect(second).toMatch(family("opus"));
    expect((await topic(id)).autoModel).toBe(second!);

    const [third] = await turn(sessionKey, `${scen}-third`);
    expect(third).toBe(second!);
  }, 120_000);
}

test("under every threshold the chat stays on the everyday model", async () => {
  const { id, sessionKey } = await chat("auto small");
  await turn(sessionKey, "a-few-tools");
  await turn(sessionKey, "at-the-limit");
  const [next] = await turn(sessionKey, "small-next");
  expect(next).toMatch(family("sonnet"));
  expect((await topic(id)).autoModel).toBeUndefined();
}, 120_000);

test("a model chosen by hand is not touched", async () => {
  const { id, sessionKey } = await chat("auto by hand");
  const [everyday] = await turn(sessionKey, "by-hand-first");
  await send(`/api/topics/${id}`, { provider: "topics", model: everyday }, "PATCH");
  await turn(sessionKey, "big-context");
  const [next] = await turn(sessionKey, "by-hand-next");
  expect(next).toBe(everyday!);
  expect((await topic(id)).autoModel).toBeUndefined();
}, 120_000);
