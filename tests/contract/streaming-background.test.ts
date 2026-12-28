/**
 * `GET /api/topics/streaming` names the work a chat left running: a chat with its
 * turn closed gets a `background` row, one with its turn open keeps its turn row
 * and names the work beside it, one with nothing is not listed. The commands are
 * real ones, started through `run_command`; the open turn is a model that never
 * answers.
 *
 * @covers RUSTSRV-01 BGVIS-07
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { startTarget, type Target } from "./target";
import { writeFixtureRepo } from "./cases";
import { openGolden } from "./runner";

const golden = openGolden(join(import.meta.dir, "golden", "streaming-background.json"));
const held = Promise.withResolvers<void>();
const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "working" }, finish_reason: null }] })}\n\n`;

let model: ReturnType<typeof Bun.serve>;
let target: Target;
let repo: string;
const processes: string[] = [];

beforeAll(async () => {
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "contract-model" }] });
      return new Response(new ReadableStream({
        async start(out) {
          out.enqueue(new TextEncoder().encode(chunk));
          await held.promise;
          out.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  target = await startTarget();
  repo = writeFixtureRepo(target);
}, 120_000);

afterAll(async () => {
  held.resolve();
  // A command has a process group of its own: ending the server does not end it.
  for (const id of processes) await fetch(`${target.base}/api/scripts/${id}/stop`, { method: "POST" }).catch(() => {});
  await target?.stop();
  model?.stop(true);
  golden.save();
}, 60_000);

async function send(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<any> {
  const res = await fetch(target.base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(res.ok, `${method} ${path}: ${res.status} ${res.ok ? "" : await res.text()}`).toBe(true);
  return res.json();
}

const chat = async (name: string) => (await send("/api/topics", { name, projectPath: repo })) as { id: string; sessionKey: string };

test("streaming names the running commands of a chat, turn open or not", async () => {
  await send("/api/providers/endpoints", { label: "Contract", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  const closed = await chat("Turn closed");
  const open = await chat("Turn open");
  const idle = await chat("Nothing running");
  await send(`/api/topics/${open.id}`, { provider: "direct-contract" }, "PATCH");

  const turn = await fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey: open.sessionKey, messages: [{ role: "user", content: "Work." }] }),
  });
  expect(turn.status).toBe(200);
  const reader = turn.body!.getReader();
  await reader.read();

  for (const [c, label] of [[closed, "Watch the closed chat"], [open, "Watch the open chat"]] as const) {
    const started = await send(`/api/sessions/${encodeURIComponent(c.sessionKey)}/commands/run`, { command: "sleep 120", description: label });
    processes.push(started.processId);
  }

  const names = new Map([[closed.id, "<closed>"], [closed.sessionKey, "<closed>"], [open.id, "<open>"], [open.sessionKey, "<open>"], [idle.id, "<idle>"], [idle.sessionKey, "<idle>"]]);
  const steady = (value: unknown, key = ""): unknown => {
    if (Array.isArray(value)) return value.map((v) => steady(v));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, steady(v, k)]));
    if (key === "processId" || key === "startedAt") return typeof value;
    return typeof value === "string" ? names.get(value) ?? value : value;
  };
  golden.check("the three chats", steady(await send("/api/topics/streaming")), "value");

  // The Stop of a chat whose only work is a command has no turn and no CLI to stop.
  golden.check("stop of the closed chat", steady(await send("/api/chat/abort", { sessionKey: closed.sessionKey })), "value");
  await reader.cancel();
}, 60_000);
