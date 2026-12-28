/**
 * A turn whose report ends on a decision line pins it, on either server: it goes
 * when the next report stops waiting, and once answered it survives a restart.
 *
 * @covers OPENQ-14
 */
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

const LINE = "Ready to go.\n\n(1, to decide): Ship it today? (recommended: yes)";
const delta = (body: object, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: body, finish_reason: finish }] })}\n\n`;

let model: ReturnType<typeof Bun.serve>;
let target: Target;

beforeAll(async () => {
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "contract-model" }] });
      const { messages } = (await req.json()) as { messages: { role: string; content: unknown }[] };
      const said = JSON.stringify(messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
      const reply = said.includes("MOVE-ON") ? "All done." : LINE;
      return new Response(`${delta({ content: reply }, null)}${delta({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  target = await startTarget();
}, 120_000);

afterAll(async () => {
  await target?.stop();
  model?.stop(true);
}, 60_000);

async function send(path: string, body: unknown, method = "POST"): Promise<any> {
  const res = await fetch(target.base + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true);
  return res.json();
}

async function turn(sessionKey: string, content: string): Promise<void> {
  const res = await fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }] }),
  });
  expect(res.status).toBe(200);
  await res.text();
}

async function questions(topicId: string): Promise<{ id: string; question: string }[]> {
  const res = await fetch(`${target.base}/api/topics/${topicId}/open-questions`);
  return ((await res.json()) as { questions: { id: string; question: string }[] }).questions;
}

/** The turn end runs after the stream has closed: the list is read until it agrees. */
async function listed(topicId: string, count: number) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const found = await questions(topicId);
    if (found.length === count || Date.now() > deadline) {
      expect(found).toHaveLength(count);
      return found;
    }
    await Bun.sleep(100);
  }
}

async function restart(): Promise<void> {
  // taskkill exits non-zero when one process of the tree is already gone: the
  // wait below is what says the server stopped.
  if (process.platform === "win32") try { execFileSync("taskkill", ["/pid", String(target.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* see above */ }
  else process.kill(-target.pid, "SIGKILL");
  const gone = Date.now() + 15_000;
  while (await fetch(`${target.base}/api/topics`).then(() => true, () => false)) {
    if (Date.now() > gone) throw new Error("the server did not stop");
    await Bun.sleep(100);
  }
  target.relaunch();
  const back = Date.now() + 90_000;
  while (!(await fetch(`${target.base}/api/topics`).then((r) => r.ok, () => false))) {
    if (Date.now() > back) throw new Error(`the server did not come back:\n${target.log().slice(-4000)}`);
    await Bun.sleep(150);
  }
}

test("a decision line is pinned, withdrawn when the wait ends, and stays answered across a restart", async () => {
  await send("/api/providers/endpoints", { label: "Contract", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  const { id, sessionKey } = await send("/api/topics", { name: "Declared wait contract" });
  await send(`/api/topics/${id}`, { provider: "direct-contract" }, "PATCH");

  await turn(sessionKey, "Prepare the release.");
  const [pinned] = await listed(id, 1);
  expect(pinned!.question).toBe("Ship it today?");

  await turn(sessionKey, "MOVE-ON, nothing to decide any more.");
  await listed(id, 0);

  await turn(sessionKey, "Prepare it again.");
  const [again] = await listed(id, 1);
  // The answer closes it; the agent then writes the very same line.
  await turn(sessionKey, `Answer to open question ${again!.id.slice(0, 8)} «${again!.question}»:\nyes`);
  await listed(id, 0);
  await restart();
  // The boot sweep runs after the server listens: give it time to be wrong.
  await Bun.sleep(3_000);
  expect(await questions(id)).toHaveLength(0);
}, 180_000);
