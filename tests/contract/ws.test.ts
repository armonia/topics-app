/**
 * WebSocket contract: the app socket (greeting, requests, broadcasts) and the terminal socket.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

let target: Target;
beforeAll(async () => { target = await startTarget(); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

interface Client {
  socket: WebSocket;
  frames: any[];
  raw: string[];
  /** Which opcode each frame of `raw` came with. */
  binary: boolean[];
  next(match: (frame: any) => boolean, ms?: number): Promise<any>;
  send(frame: unknown): void;
}

async function connect(path = "/ws"): Promise<Client> {
  const socket = new WebSocket(target.wsBase + path);
  socket.binaryType = "arraybuffer";
  const frames: any[] = [];
  const raw: string[] = [];
  const binary: boolean[] = [];
  const waiting: Array<() => void> = [];
  socket.onmessage = (event) => {
    const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
    raw.push(text);
    binary.push(typeof event.data !== "string");
    try { frames.push(JSON.parse(text)); } catch { frames.push(null); }
    for (const wake of waiting.splice(0)) wake();
  };
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  return {
    socket,
    frames,
    raw,
    binary,
    send: (frame) => socket.send(typeof frame === "string" ? frame : JSON.stringify(frame)),
    async next(match, ms = 5000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = frames.find((f) => f && match(f));
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`no such frame; got ${frames.map((f) => f?.type).join(", ")}`);
        await Promise.race([new Promise<void>((wake) => waiting.push(wake)), Bun.sleep(100)]);
      }
    },
  };
}

const ofType = (type: string) => (frame: any) => frame.type === type;

/** What a fresh window is told before it asks for anything. The order is not part of the contract. */
const GREETING = ["connected", "welcome", "ui-state:init", "providers:snapshot", "attention:init", "turn:snapshot"];

describe("app socket", () => {
  test("greets a window with the state it draws first", async () => {
    const client = await connect();
    for (const type of GREETING) await client.next(ofType(type));
    expect(await client.next(ofType("welcome"))).toMatchObject({ protocolVersion: expect.any(Number), capabilities: expect.any(Array) });
    client.socket.close();
  });

  test("answers ping", async () => {
    const client = await connect();
    client.send({ type: "ping" });
    await client.next(ofType("pong"));
    client.socket.close();
  });

  test("survives a frame it does not understand", async () => {
    const client = await connect();
    client.send("{not json");
    client.send({ type: "no-such-type" });
    client.send({ type: "ping" });
    await client.next(ofType("pong"));
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    client.socket.close();
  });

  test("tells every window about a write made over HTTP", async () => {
    const [a, b] = [await connect(), await connect()];
    const res = await fetch(`${target.base}/api/topics`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Socket contract" }) });
    const { id } = (await res.json()) as { id: string };
    for (const client of [a, b]) expect((await client.next(ofType("topic:created"))).topic.id).toBe(id);
    a.socket.close();
    b.socket.close();
  });

  test("relays typing to the others with the topic in front, not to the sender", async () => {
    const [a, b] = [await connect(), await connect()];
    for (const client of [a, b]) {
      client.send({ type: "focus", topicId: "contract-topic" });
      client.send({ type: "ping" });
      await client.next(ofType("pong"));
    }
    a.send({ type: "typing", topicId: "contract-topic", text: "hel" });
    expect(await b.next(ofType("typing"))).toMatchObject({ topicId: "contract-topic", text: "hel" });
    // A second pong: whatever the server owed the sender for the typing has left by then.
    a.frames.splice(0);
    a.send({ type: "ping" });
    await a.next(ofType("pong"));
    expect(a.frames.some((f) => f?.type === "typing")).toBe(false);
    a.socket.close();
    b.socket.close();
  });

  test("relays a drag to the other windows with its source", async () => {
    const [a, b] = [await connect(), await connect()];
    a.send({ type: "drag:start", topicId: "contract-topic", windowId: "window-a" });
    expect(await b.next(ofType("drag:start"))).toMatchObject({ sourceWindowId: "window-a" });
    a.socket.close();
    b.socket.close();
  });

  test("puts an announced window in the roster", async () => {
    const client = await connect();
    client.send({ type: "presence:announce", windowId: "window-contract", windowLabel: "main", detached: false, topicIds: [], tabs: [] });
    const roster = await client.next((f) => f.type === "presence:windows" && JSON.stringify(f).includes("window-contract"));
    expect(roster).toBeDefined();
    client.socket.close();
  });

  test("refuses a page of another origin", async () => {
    const res = await fetch(`${target.base}/ws`, {
      headers: { origin: "https://attacker.example.com", upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
    });
    expect(res.status).toBe(403);
  });
});

async function openTerminal(): Promise<string> {
  const res = await fetch(`${target.base}/api/terminal/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: target.home, cols: 80, rows: 24 }),
  });
  expect(res.ok).toBe(true);
  const body = (await res.json()) as any;
  return body.id ?? body.session.id;
}

async function output(client: Client, text: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!client.raw.join("").includes(text)) {
    if (Date.now() > deadline) throw new Error(`no output: ${client.raw.join("").slice(-400)}`);
    await Bun.sleep(100);
  }
}

describe("terminal socket", () => {
  test("replays, then carries keystrokes and output", async () => {
    const client = await connect(`/ws/terminal/${await openTerminal()}`);
    await client.next(ofType("replay-end"), 20_000);
    client.socket.send("echo contract-$((6*7))\r");
    await output(client, "contract-42");
    client.socket.close();
  }, 60_000);

  test("takes keystrokes in a binary frame, and replays the scrollback in one", async () => {
    const id = await openTerminal();
    const first = await connect(`/ws/terminal/${id}`);
    await first.next(ofType("replay-end"), 20_000);
    first.socket.send(new TextEncoder().encode("echo binary-$((6*7))\r"));
    await output(first, "binary-42");
    const live = first.binary.filter((_, i) => i > first.frames.findIndex((frame) => frame?.type === "replay-end") && !first.frames[i]);
    expect(live.length).toBeGreaterThan(0);
    expect(live.some(Boolean), "live output is a text frame, unlike the replay").toBe(false);
    first.socket.close();

    const second = await connect(`/ws/terminal/${id}`);
    await second.next(ofType("replay-end"), 20_000);
    const replay = second.raw.findIndex((text) => text.includes("binary-42"));
    expect(replay).toBeGreaterThanOrEqual(0);
    expect(second.binary[replay], "the scrollback must arrive as a binary frame").toBe(true);
    const marker = second.frames.findIndex((frame) => frame?.type === "replay-end");
    expect(replay).toBeLessThan(marker);
    expect(second.binary[marker], "the end of the replay is a text frame").toBe(false);
    second.socket.close();
  }, 60_000);
});
