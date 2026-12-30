/**
 * CONTRACT of what the row shows while a call is written and while it runs: the
 * Rust turn host against Bun's own functions, on the same call. Runs on the Rust
 * executable unless `TOPICS_TURN_HOST_CMD` names another host.
 *
 * @covers CHAT-TOOL-19 @covers CHAT-TOOL-20
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { extractPartialToolArgs } from "../partial-tool-input";
import { CODING_TOOLS, executeTool } from "./tools";
import { events, startHost } from "./turn-host-harness";

const WRITTEN = Array.from({ length: 120 }, (_, i) => `line ${i + 1} "quoted" \\ è ${"word ".repeat(6)}`).join("\n");
const TOOL = "mcp__srv__echo";

/** A body written piece by piece, with a pause after each. */
function pieces(parts: Array<[text: string, pauseMs: number]>): Response {
  return new Response(new ReadableStream({
    async start(controller) {
      for (const [text, pauseMs] of parts) {
        controller.enqueue(new TextEncoder().encode(text));
        await Bun.sleep(pauseMs);
      }
      controller.close();
    },
  }), { headers: { "content-type": "text/plain" } });
}

describe("turn host, a call while it is written and while it runs", () => {
  let fake: FakeAnthropic;
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  const asked: Array<string | null> = [];
  const newWorkspace = () => realpathSync(mkdtempSync(join(tmpdir(), "turn-host-live-")));

  beforeAll(async () => {
    server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/slow") return pieces(Array.from({ length: 3 }, () => ["z".repeat(1_000), 400]));
        asked.push(req.headers.get("x-topics-progress"));
        return pieces([
          [' {"progress":"Reading (1/3)"}\n', 400],
          // A line cut in two by the network, with the space of an answer held open.
          [' {"progress":"Read', 100],
          ['ing (2/3)"}\n ', 0],
          [JSON.stringify({ result: { content: "read\nit" } }), 0],
        ]);
      },
    });
    base = `http://127.0.0.1:${server.port}`;
    fake = await startFakeAnthropic({
      written: [{ tools: [{ name: "write_file", input: { path: "long.txt", content: WRITTEN }, argStreamMs: 1_800 }] }, { text: "wrote" }],
      says: [{ tools: [{ name: TOOL, input: { text: "hi" } }] }, { text: "heard it" }],
      slow: [{ tools: [{ name: "web_fetch", input: { url: `${base}/slow` } }] }, { text: "read" }],
    });
  });
  afterAll(async () => { server.stop(true); await fake.close(); });

  const turn = async (scen: string) => {
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${JSON.stringify({
      v: 1, sessionKey: `topic:live-${scen}`, model: "claude-sonnet-5-5", history: [{ role: "user", content: `SCEN:${scen}` }],
      tools: CODING_TOOLS, mcpTools: [{ name: TOOL, description: "echo", input_schema: { type: "object", properties: {} } }],
      workspace: newWorkspace(), server: { baseUrl: base },
    })}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"), 30_000);
    h.close();
    await h.child.exited;
    return events(h.of("t1"));
  };
  const said = (ev: Array<Record<string, unknown>>) => ev.filter((e) => e.e === "tool_update").map((e) => String(e.r));

  test("a file: its name, the end of its text and the lines above", async () => {
    const ev = await turn("written");
    const texts = ev.filter((e) => e.e === "tool_args" && e.partial).map((e) => e.args as { path?: string; content?: string; lines_above?: number })
      .filter((a) => a.content !== undefined);
    expect(texts.length).toBeGreaterThan(8);
    for (const a of texts) {
      // Whole lines of the file, from the one the count says.
      expect(WRITTEN.split("\n").slice(a.lines_above).join("\n").startsWith(a.content!)).toBe(true);
      // The very piece Bun's loop shows for as much of the call.
      const above = WRITTEN.split("\n").slice(0, a.lines_above).join("\n").length + (a.lines_above ? 1 : 0);
      const open = JSON.stringify({ path: "long.txt", content: WRITTEN.slice(0, above + a.content!.length) }).slice(0, -2);
      expect(extractPartialToolArgs("write_file", open)).toEqual(a as never);
    }
    expect(texts.at(-1)!.lines_above).toBeGreaterThan(texts[0]!.lines_above!);
    expect(ev.find((e) => e.e === "tool_args" && !e.partial)!.args).toEqual({ path: "long.txt", content: WRITTEN });
  }, 40_000);

  test("an MCP tool: what its server says is on the row before the answer", async () => {
    const ev = await turn("says");
    expect(asked).toEqual(["1"]);
    expect(said(ev)).toEqual(["Reading (1/3)", "Reading (2/3)"]);
    expect(ev.findLastIndex((e) => e.e === "tool_update")).toBeLessThan(ev.findIndex((e) => e.e === "tool_result"));
    expect(ev.find((e) => e.e === "tool_result")!.r).toBe("read\nit");
  }, 40_000);

  test("a page: how much of it has arrived, as Bun's loop says it", async () => {
    const bun: string[] = [];
    await executeTool("web_fetch", { url: `${base}/slow` }, { workspace: newWorkspace(), onOutput: (tail) => bun.push(tail) });
    expect(said(await turn("slow"))).toEqual([1_000, 2_000, 3_000].map((n) => `[topics: received ${n}]`));
    expect(bun).toEqual([1_000, 2_000, 3_000].map((n) => `[topics: received ${n}]`));
  }, 40_000);
});
