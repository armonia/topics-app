/**
 * The page nobody shows (`server/browser-background-host.ts`): the desktop app
 * reads one order per line, mounts the page and registers as its executor, and
 * `open_browser_pane` waits for that before it navigates. The app is this test.
 *
 * @covers NATDEL-06
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "./target";

type Json = Record<string, unknown>;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PAGE = "https://example.com/night";

let target: Target;
beforeAll(async () => { target = await startTarget(); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

const listen = (signal?: AbortSignal, token = target.daemonToken()) =>
  fetch(`${target.base}/__daemon/background-browser`, { headers: { authorization: `Bearer ${token}` }, signal });

/** The shell's side of the connection: its orders, in order. */
async function connect() {
  const cut = new AbortController();
  let answer = await listen(cut.signal);
  // The end of an earlier connection takes a moment to be heard.
  for (let i = 0; answer.status === 409 && i < 100; i++) {
    await new Promise((done) => setTimeout(done, 50));
    answer = await listen(cut.signal);
  }
  const orders: Json[] = [];
  let text = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of answer.body!) {
        text += decoder.decode(chunk, { stream: true });
        const lines = text.split("\n");
        text = lines.pop()!;
        orders.push(...lines.filter(Boolean).map((line) => JSON.parse(line) as Json));
      }
    } catch { /* cut by the test */ }
  })();
  return { answer, orders, quit: async () => { cut.abort(); await reading; } };
}

async function until<T>(what: string, read: () => T | undefined | false | null): Promise<T> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
    const found = read();
    if (found) return found;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`never happened: ${what}\n${target.log().slice(-2000)}`);
}

/** A page of the app: answers every op and remembers it. */
async function mount(context: string, background: "card" | "filed" | null) {
  const ops: Json[] = [];
  const socket = new WebSocket(`${target.wsBase}/ws/browser/${context}?executor=1&client=app-1${background ? `&background=${background}` : ""}`);
  await new Promise((open, failed) => { socket.onopen = open; socket.onerror = failed; });
  let page = "about:blank";
  socket.onmessage = (event) => {
    const frame = JSON.parse(String(event.data)) as Json & { args?: Json };
    if (frame.type !== "browser_op") return;
    ops.push(frame);
    if (frame.tool === "browser_open") page = String(frame.args!.url);
    const result = frame.tool === "browser_screenshot" ? { data: PNG, mime: "image/png" } : { url: page, title: "Night" };
    socket.send(JSON.stringify({ type: "browser_op_result", opId: frame.opId, result }));
  };
  socket.send(JSON.stringify({ type: "register_native_executor" }));
  return { ops, socket, close: () => socket.close(1000) };
}

const post = async (path: string, body: Json, headers: Record<string, string> = {}) => {
  const res = await fetch(`${target.base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Json };
};

async function chat(name: string): Promise<string> {
  const made = await post("/api/topics", { name });
  return String((made.body.topic as Json | undefined)?.id ?? made.body.id);
}

describe("a page no window shows", () => {
  test("the stream wants the daemon token, and one app at a time", async () => {
    expect((await listen(undefined, "0".repeat(64))).status).toBe(401);
    const first = await connect();
    expect([first.answer.status, first.answer.headers.get("content-type"), first.answer.headers.get("cache-control")])
      .toEqual([200, "application/x-ndjson", "no-store"]);
    const second = await listen();
    expect([second.status, await second.json()]).toEqual([409, { error: "another desktop app is already connected" }]);
    await first.quit();
    // The end of the first connection is heard: the place is free again.
    const next = await connect();
    expect(next.answer.status).toBe(200);
    await next.quit();
  }, 40_000);

  test("opening a pane for a chat nobody shows waits for the app's page, then navigates it", async () => {
    const id = await chat("Night");
    const app = await connect();
    try {
      const opening = post(`/api/topics/${id}/browser/open-pane`, { url: PAGE });
      const order = await until("an order", () => app.orders[0]);
      expect(order).toEqual({ op: "host", contextId: id, url: "about:blank", chatTopicId: id });
      const page = await mount(id, "filed");
      const { status, body } = await opening;
      const { media, ...answer } = body;
      expect([status, answer]).toEqual([200, { url: PAGE, title: "Night", visible: true, contextId: id }]);
      expect(String(media)).toEndWith(".png");
      // Navigated once, in the page of the app, and photographed there.
      expect(page.ops.map((op) => [op.tool, op.args])).toEqual([["browser_open", { url: PAGE }], ["browser_screenshot", {}]]);

      const token = { authorization: `Bearer ${target.daemonToken()}` };
      const read = await post(`/api/topics/${id}/browser/eval`, { expression: "1" }, token);
      expect([read.status, read.body.url]).toEqual([200, PAGE]);
      expect(page.ops.at(-1)).toMatchObject({ tool: "browser_eval", args: { expression: "1" } });
      const shot = await post(`/api/topics/${id}/browser/screenshot`, {}, token);
      expect([shot.status, shot.body.format, String(shot.body.path).endsWith(".png")]).toEqual([200, "png", true]);
      // Asked once: the page is there.
      expect(app.orders.length).toBe(1);
      page.close();
    } finally {
      await app.quit();
    }
  }, 60_000);

  test("a file is uploaded from the allowed folders only", async () => {
    const id = await chat("Upload");
    const page = await mount(id, null);
    try {
      const token = { authorization: `Bearer ${target.daemonToken()}` };
      const allowed = join(target.appDataDir, "media");
      mkdirSync(allowed, { recursive: true });
      writeFileSync(join(allowed, "cv.txt"), "hello");
      writeFileSync(join(target.home, "secret.txt"), "secret");
      const refused = await post(`/api/topics/${id}/browser/upload`, { path: join(target.home, "secret.txt") }, token);
      expect([refused.status, String(refused.body.error).startsWith("browser_upload:")]).toEqual([502, true]);
      expect(page.ops).toEqual([]);
      expect((await post(`/api/topics/${id}/browser/upload`, { path: join(allowed, "cv.txt"), ref: 3 }, token)).status).toBe(200);
      expect(page.ops[0]).toMatchObject({ tool: "browser_upload", args: { ref: 3, dataB64: "aGVsbG8=", filename: "cv.txt", mime: "text/plain" } });
    } finally {
      page.close();
    }
  }, 60_000);
});
