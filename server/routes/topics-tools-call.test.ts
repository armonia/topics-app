/**
 * `POST /api/topics-tools/call` through the real MCP router: one Topics tool
 * run with `executeTopicsTool`, for the Rust turn host. The tool handlers call
 * this server back (`topicsAppBaseUrl()`), here a stub on `PORT` that plays the
 * session routes they use.
 *
 * @covers CCLI-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpRouter } from "./mcp";

const TOKEN = "b".repeat(64);
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const saved = { TOPICS_HOME: process.env.TOPICS_HOME, PORT: process.env.PORT, NO_TLS: process.env.NO_TLS };
let home: string;
let png: string;
let stub: ReturnType<typeof Bun.serve>;
const seen: Array<{ path: string; daemonToken: string | null }> = [];
const mailKeys: unknown[] = [];
/** Requests the stub holds open, and whether their caller gave up on them. */
const held: Array<{ aborted: boolean }> = [];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "topics-tools-call-"));
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
  png = join(home, "shot.png");
  writeFileSync(png, Buffer.from(PNG_1X1, "base64"));
  stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push({ path, daemonToken: req.headers.get("x-daemon-token") });
      if (path.endsWith("/outbound/mail")) {
        mailKeys.push((await req.json() as { key: unknown }).key);
        return Response.json({ sent: true, account: "one" });
      }
      if (path.endsWith("/goal")) return Response.json({ goal: { id: "g1", content: "ship it" } });
      if (path.endsWith("/browser/screenshot")) return Response.json({ path: png, format: "png" });
      if (path.endsWith("/scripts/hold/wait")) {
        const entry = { aborted: false };
        held.push(entry);
        await new Promise<void>((resolve) => req.signal.addEventListener("abort", () => { entry.aborted = true; resolve(); }, { once: true }));
        return new Response(null, { status: 499 });
      }
      return Response.json({ error: "no such route" }, { status: 404 });
    },
  });
  process.env.TOPICS_HOME = home;
  process.env.PORT = String(stub.port);
  process.env.NO_TLS = "1";
});

afterAll(() => {
  stub.stop(true);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

const router = createMcpRouter({
  json: (b: unknown) => Response.json(b),
  readJSON: (r: Request) => r.json().catch(() => null),
  errorResponse: (status: number, message: string) => Response.json({ error: message }, { status }),
} as never);

async function post(body: unknown, opts: { token?: string | null; signal?: AbortSignal } = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token) headers["x-daemon-token"] = token;
  const req = new Request("http://x/api/topics-tools/call", { method: "POST", headers, body: JSON.stringify(body), signal: opts.signal });
  return (await router(req, new URL(req.url), "/api/topics-tools/call", "POST")) as Response;
}

type Answer = { result: { content: string; isError?: boolean; images?: Array<{ mediaType: string; data: string; label: string }> } };

describe("POST /api/topics-tools/call", () => {
  test("refuses a caller without the daemon token, as /api/mcp/call does", async () => {
    expect((await post({ name: "get_goal", sessionKey: "topic:a" }, { token: null })).status).toBe(401);
    expect((await post({ name: "get_goal", sessionKey: "topic:a" }, { token: "c".repeat(64) })).status).toBe(401);
  });

  test("a name and a session key are required", async () => {
    expect((await post({ sessionKey: "topic:a" })).status).toBe(400);
    expect((await post({ name: "get_goal" })).status).toBe(400);
  });

  test("runs the tool against this server with the turn's session key and this server's daemon token", async () => {
    const res = await post({ name: "get_goal", input: {}, sessionKey: "topic:a" });
    expect(res.status).toBe(200);
    expect(await res.json() as Answer).toEqual({ result: { content: "Active goal (id=g1): ship it" } });
    const call = seen.find((s) => s.path === "/api/sessions/topic%3Aa/goal")!;
    expect(call.daemonToken).toBe(TOKEN);
  });

  test("a name outside the table, or outside the profile, is an error result as in the server's loop", async () => {
    expect(await (await post({ name: "nope", sessionKey: "topic:a" })).json() as Answer).toEqual({ result: { content: "tool sconosciuto: nope", isError: true } });
    expect(await (await post({ name: "get_goal", sessionKey: "topic:a", profile: "global-orchestrator" })).json() as Answer)
      .toEqual({ result: { content: "tool not available in this session profile: get_goal", isError: true } });
  });

  test("a send made again under the same call id reaches the outbound route with the same key", async () => {
    const mail = { name: "send_mail", input: { to: "a@example.test", subject: "s", body: "b" }, sessionKey: "topic:a", callId: "18a2-1f-0" };
    for (let i = 0; i < 2; i++) expect((await (await post(mail)).json() as Answer).result.isError).toBeUndefined();
    expect(mailKeys).toEqual(["18a2-1f-0", "18a2-1f-0"]);
  });

  test("browser_screenshot with inline answers the picture as an image next to the text", async () => {
    const a = await (await post({ name: "browser_screenshot", input: { inline: true }, sessionKey: "topic:a" })).json() as Answer;
    expect(a.result.images).toEqual([{ mediaType: "image/png", data: PNG_1X1, label: png }]);
    expect(JSON.parse(a.result.content)).toEqual({ path: png, format: "png" });
  });

  test("the caller closing the request stops the tool: its own request to the server is aborted", async () => {
    const caller = new AbortController();
    const res = await post({ name: "wait_for_process", input: { process_id: "hold", timeout_ms: 60_000 }, sessionKey: "topic:a" }, { signal: caller.signal });
    expect(res.status).toBe(200);
    const stop = Date.now() + 5_000;
    while (held.length === 0 && Date.now() < stop) await Bun.sleep(20);
    expect(held.length).toBe(1);
    caller.abort();
    await res.body?.cancel().catch(() => {});
    while (!held[0]!.aborted && Date.now() < stop) await Bun.sleep(20);
    expect(held[0]!.aborted).toBe(true);
  });
});
