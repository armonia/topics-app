/**
 * THE ENDLESS RE-READ. More images than the history keeps: the oldest leaves,
 * the placeholder sends the model back to the file, reading it pushes another
 * one out, and the turn never ends (one sub-agent, 36 images, over an hour).
 *
 * The scripted model here is the worst case: it asks again for every image it
 * no longer has in front of it, and only stops when a read is refused.
 *
 * @covers RT-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { deflateSync, crc32 } from "node:zlib";
import { runAgentTurn, type AgentMessage } from "./agent-loop";
import { IMAGE_HISTORY_COUNT_BUDGET, enforceImageHistoryBudget } from "./compaction";
import { historyFromPersistedThread } from "./history-rehydrate";
import { executeTool } from "./tools";
import { MAX_IMAGE_VIEWS, countImageViews, imageContentId } from "./image-views";
import type { StreamHandler } from "../types";

const IMAGES = 36;

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(Number(crc32(body)) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** A real 4x4 PNG, a different colour per `n` so every file is its own image. */
function png(n: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(4).fill([n % 256, (n * 7) % 256, 90]).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array(4).fill(row)))), chunk("IEND", Buffer.alloc(0)),
  ]);
}

const HOME_BEFORE = process.env.HOME;
const KEYCHAIN_BEFORE = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
const realFetch = globalThis.fetch;
let homeDir = "";
let ws = "";

beforeAll(() => {
  homeDir = mkdtempSync(join(tmpdir(), "reread-home-"));
  ws = mkdtempSync(join(tmpdir(), "reread-ws-"));
  mkdirSync(join(homeDir, ".claude"), { recursive: true });
  writeFileSync(join(homeDir, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }));
  process.env.HOME = homeDir;
  delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
  for (let i = 0; i < IMAGES; i++) writeFileSync(join(ws, `shot-${i}.png`), png(i));
});
afterAll(() => {
  globalThis.fetch = realFetch;
  if (HOME_BEFORE === undefined) delete process.env.HOME; else process.env.HOME = HOME_BEFORE;
  if (KEYCHAIN_BEFORE !== undefined) process.env.TOPICS_CREDENTIALS_KEYCHAIN = KEYCHAIN_BEFORE;
  for (const d of [homeDir, ws]) rmSync(d, { recursive: true, force: true });
});

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const start = { type: "message_start", message: { usage: { input_tokens: 10 } } };
const readRound = (n: number, path: string) => sse([
  start,
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: "read_file", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path }) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
]);
const verdictRound = sse([
  start,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "verdict" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
]);

/** The paths whose pixels are in the request, and whether the last result was a refusal. */
function lookAt(body: { messages: Array<{ content: unknown }> }): { visible: Set<string>; refused: boolean } {
  const visible = new Set<string>();
  for (const m of body.messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as Array<Record<string, any>>) {
      if (b.type !== "tool_result" || !Array.isArray(b.content) || !b.content.some((c: any) => c.type === "image")) continue;
      visible.add(String(b.content[0].text).split(" (")[0]!);
    }
  }
  const last = body.messages.at(-1)!.content;
  const refused = Array.isArray(last) && (last as Array<Record<string, any>>).some((b) => b.type === "tool_result" && b.is_error);
  return { visible, refused };
}

const silent = { onTextDelta: () => {}, onToolStart: () => {}, onToolResult: () => {}, onDone: () => {}, onError: () => {} } as StreamHandler;

describe("re-reading images that left the context", () => {
  test("36 images, fewer kept in the context: the turn ends with a text within a fixed number of reads", async () => {
    expect(IMAGE_HISTORY_COUNT_BUDGET).toBeLessThan(IMAGES);
    const ceiling = IMAGES * MAX_IMAGE_VIEWS + 1;
    let reads = 0;
    let next = 0;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      const { visible, refused } = lookAt(JSON.parse(String(init?.body)));
      let path: string | undefined;
      if (next < IMAGES) path = `shot-${next++}.png`;
      else if (!refused && reads <= ceiling) path = Array.from({ length: IMAGES }, (_, i) => `shot-${i}.png`).find((p) => !visible.has(p));
      if (!path) return new Response(verdictRound, { status: 200 });
      return new Response(readRound(++reads, path), { status: 200 });
    }) as unknown as typeof fetch;

    const history: AgentMessage[] = [{ role: "user", content: "look at the 36 images and give a verdict" }];
    const out = await runAgentTurn({ model: "claude-sonnet-4-5", history, toolContext: { workspace: ws }, autonomy: "auto-apply" }, silent);
    expect(out.turnEnd.end).toBe("end_turn");
    expect(out.text).toBe("verdict");
    expect(reads).toBeLessThanOrEqual(ceiling);
  }, 30_000);

  test("an image can be opened eight times in a chat; the ninth read is refused, a changed file is a new image", async () => {
    const history: AgentMessage[] = [{ role: "user", content: "look" }];
    let n = 0;
    const open = async (path: string) => {
      let result = "";
      let failed = false;
      let round = 0;
      globalThis.fetch = (async () => new Response(round++ === 0 ? readRound(++n, path) : verdictRound, { status: 200 })) as unknown as typeof fetch;
      await runAgentTurn(
        { model: "claude-sonnet-4-5", history, toolContext: { workspace: ws }, autonomy: "auto-apply" },
        { ...silent, onToolResult: (_id: string, r: unknown, isError?: boolean) => { result = String(r); failed = !!isError; } } as StreamHandler,
      );
      history.push({ role: "user", content: "again" });
      return { result, failed };
    };

    writeFileSync(join(ws, "same.png"), png(1));
    for (let i = 0; i < MAX_IMAGE_VIEWS; i++) expect((await open("same.png")).failed).toBe(false);
    const ninth = await open("same.png");
    expect(ninth.failed).toBe(true);
    expect(ninth.result).toContain("already opened this image 8 times");

    writeFileSync(join(ws, "same.png"), png(2));
    expect((await open("same.png")).failed).toBe(false);
  });

  test("the placeholder says the image was seen and does not send the model back to the file", async () => {
    const out = await executeTool("read_file", { path: "shot-0.png" }, { workspace: ws });
    const history: AgentMessage[] = [{ role: "user", content: "look" }];
    for (let i = 0; i <= IMAGE_HISTORY_COUNT_BUDGET; i++) {
      history.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "read_file", input: { path: "shot-0.png" } }] });
      history.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: out.content }, { type: "image" } as never] }] });
    }
    history.push({ role: "assistant", content: "noted" });
    const pruned = JSON.stringify(enforceImageHistoryBudget(history)[2]);
    expect(pruned).toContain("already viewed");
    expect(pruned).not.toMatch(/read_file|rileggi/);

    const rebuilt = JSON.stringify(historyFromPersistedThread([
      { role: "user", content: "look" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: "shot-0.png" }, status: "success", result: out.content }] },
      { role: "user", content: "and now?" },
    ]));
    expect(rebuilt).toContain("already viewed");
    expect(rebuilt).not.toContain("rileggi");
  });

  test("the count survives a resume: the history rebuilt from the database still knows the looks", async () => {
    const out = await executeTool("read_file", { path: "shot-0.png" }, { workspace: ws });
    const toolCalls = Array.from({ length: MAX_IMAGE_VIEWS }, (_, i) => (
      { id: `t${i}`, name: "read_file", args: { path: "shot-0.png" }, status: "success" as const, result: out.content }
    ));
    const rebuilt = historyFromPersistedThread([
      { role: "user", content: "look" },
      { role: "assistant", content: "", toolCalls },
      { role: "user", content: "and now?" },
    ]);
    const blocks = rebuilt.flatMap((m) => (typeof m.content === "string" ? [] : m.content));
    const bytes = readFileSync(join(ws, "shot-0.png"));
    expect(countImageViews(blocks, imageContentId(bytes))).toBe(MAX_IMAGE_VIEWS);
  });

  test("an image dropped before the model ever saw it is not called viewed", () => {
    const history: AgentMessage[] = [{ role: "user", content: "look" }];
    history.push({ role: "assistant", content: [{ type: "tool_use", id: "t", name: "read_file", input: {} }] });
    history.push({ role: "user", content: Array.from({ length: IMAGE_HISTORY_COUNT_BUDGET + 1 }, (_, i) => ({
      type: "tool_result" as const, tool_use_id: `t${i}`, content: [{ type: "text", text: `a${i}.png (4x4, image attached)` }, { type: "image" }] as never,
    })) });
    const first = JSON.stringify((enforceImageHistoryBudget(history)[2]!.content as unknown[])[0]);
    expect(first).toContain("not shown");
    expect(first).not.toContain("already viewed");
  });
});
