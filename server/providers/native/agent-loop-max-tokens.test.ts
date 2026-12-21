/**
 * A ROUND CUT BY THE OUTPUT CAP IS RESUMED, NOT DECLARED FINISHED (card f61606ed).
 * Streams use the exact Anthropic shape: the cut tool_use closes with its partial
 * JSON, then `message_delta` carries `stop_reason: "max_tokens"`.
 *
 * @covers MAXTOK-01
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runAgentTurn, MAX_TOKENS_RECOVERIES, type AgentMessage } from "./agent-loop";
import type { StreamHandler } from "../types";

const HOME_VERA = process.env.HOME;
const KEYCHAIN_VERA = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
const realFetch = globalThis.fetch;
let homeDir: string;
let ws: string;

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const start = { type: "message_start", message: { usage: { input_tokens: 10 } } };

const cutToolUse = sse([
  start,
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "bash", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"command\": \"echo ri" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 1024 } },
]);
const goodToolUse = sse([
  start,
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_2", name: "bash", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"command\": \"echo ripreso\"}" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
]);
const textRound = (text: string, stop: string) => sse([
  start,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 5 } },
]);

function script(bodies: string[]) {
  const sent: Array<Record<string, any>> = [];
  let n = 0;
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(bodies[Math.min(n++, bodies.length - 1)]!, { status: 200 });
  }) as unknown as typeof fetch;
  return sent;
}

async function run(maxTokens = 1024) {
  const history: AgentMessage[] = [{ role: "user", content: "fai" }];
  const tools: string[] = [];
  let text = "";
  const handler: StreamHandler = {
    onTextDelta: (d) => { text += d; },
    onToolStart: () => {},
    onToolResult: (_id: string, r: unknown) => { tools.push(JSON.stringify(r)); },
    onDone: () => {},
    onError: () => {},
  } as StreamHandler;
  const out = await runAgentTurn(
    { model: "claude-sonnet-4-5", maxTokens, history, toolContext: { workspace: ws }, autonomy: "auto-apply" },
    handler,
  );
  return { out, history, tools, text: () => text };
}

describe("max_tokens resumes the turn", () => {
  beforeAll(() => {
    homeDir = mkdtempSync(join(tmpdir(), "mt-home-"));
    ws = mkdtempSync(join(tmpdir(), "mt-ws-"));
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    process.env.HOME = homeDir;
    delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
  });
  beforeEach(() => {
    writeFileSync(join(homeDir, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }));
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    if (HOME_VERA === undefined) delete process.env.HOME; else process.env.HOME = HOME_VERA;
    if (KEYCHAIN_VERA !== undefined) process.env.TOPICS_CREDENTIALS_KEYCHAIN = KEYCHAIN_VERA;
    for (const d of [homeDir, ws]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  });

  test("cut in the middle of a tool_use: same round with a higher cap, then the tool runs", async () => {
    const sent = script([cutToolUse, goodToolUse, textRound("fatto", "end_turn")]);
    const { out, history, tools } = await run();
    expect(out.turnEnd.end).toBe("end_turn");
    expect(sent.length).toBe(3);
    expect(sent[1]!.max_tokens).toBeGreaterThan(sent[0]!.max_tokens);
    // the cut round never entered the history
    expect(JSON.stringify(history)).not.toContain("toolu_1");
    expect(JSON.stringify(history)).toContain("toolu_2");
    expect(tools.join("")).toContain("ripreso");
  });

  test("truncated text: the turn goes on with a resume message", async () => {
    const sent = script([textRound("prima parte", "max_tokens"), textRound(" e il resto", "end_turn")]);
    const { out, history } = await run();
    expect(out.turnEnd.end).toBe("end_turn");
    expect(sent.length).toBe(2);
    const roles = history.map((m) => m.role);
    expect(roles.slice(0, 3)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(history[2]!.content)).toContain("Output token limit hit");
  });

  test("the recoveries are capped: the turn ends max_tokens, no infinite loop", async () => {
    const sent = script([textRound("x", "max_tokens")]);
    const { out } = await run();
    expect(out.turnEnd.end).toBe("max_tokens");
    expect(sent.length).toBe(MAX_TOKENS_RECOVERIES + 1);
  });
});
