/**
 * WebSocket contract: the app socket (greeting, requests, broadcasts, resume mid-turn,
 * guests, per-message compression, a client that stops reading) and the terminal socket.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect as tcpConnect, type Socket } from "node:net";
import { inflateRawSync } from "node:zlib";
import { startTarget, type Target } from "./target";
import { openShell } from "./runner";

const lanNeeded = process.env.TOPICS_CONTRACT_NO_LAN !== "1";
const json = { "content-type": "application/json" };

let target: Target;
beforeAll(async () => { target = await startTarget({ lan: true }); }, 120_000);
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
  return client(new WebSocket(target.wsBase + path));
}

async function client(socket: WebSocket): Promise<Client> {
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

/** The run asks for the app sockets in Rust: green on Bun's own sockets would prove nothing. */
test.skipIf(!process.env.TOPICS_CONTRACT_SERVER_CMD?.match(/TOPICS_RUST_SLICES=(hub|all)/))("the app sockets are the front's when asked", () => {
  expect(target.log()).toContain("[hub] the app sockets are held here");
});

async function createTopic(name: string): Promise<{ id: string; sessionKey: string }> {
  const res = await fetch(`${target.base}/api/topics`, { method: "POST", headers: json, body: JSON.stringify({ name }) });
  return (await res.json()) as { id: string; sessionKey: string };
}

/** Sends `ping` and waits for its `pong`: everything sent before has been handled. */
async function settled(client: Client): Promise<void> {
  const before = client.frames.filter((f) => f?.type === "pong").length;
  client.send({ type: "ping" });
  const deadline = Date.now() + 10_000;
  while (client.frames.filter((f) => f?.type === "pong").length === before) {
    if (Date.now() > deadline) throw new Error("no pong");
    await Bun.sleep(10);
  }
}

/** A chat turn held open after its first piece, by a model this file serves. */
async function openTurn() {
  const release = Promise.withResolvers<void>();
  const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "contract-model" }] });
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        async start(out) {
          out.enqueue(encoder.encode(chunk({ content: "resume-first " })));
          await release.promise;
          out.enqueue(encoder.encode(`${chunk({ content: "resume-second" })}${chunk({}, "stop")}data: [DONE]\n\n`));
          out.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const label = `Resume ${model.port}`;
  const added = await fetch(`${target.base}/api/providers/endpoints`, { method: "POST", headers: json, body: JSON.stringify({ label, baseUrl: `http://127.0.0.1:${model.port}/v1` }) });
  expect(added.ok).toBe(true);
  const topic = await createTopic(label);
  const patched = await fetch(`${target.base}/api/topics/${topic.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ provider: `direct-resume-${model.port}` }) });
  expect(patched.ok).toBe(true);
  const turn = await fetch(`${target.base}/api/chat`, { method: "POST", headers: json, body: JSON.stringify({ sessionKey: topic.sessionKey, messages: [{ role: "user", content: "Go." }] }) });
  expect(turn.status).toBe(200);
  const reader = turn.body!.getReader();
  let seen = "";
  while (!seen.includes("resume-first")) {
    const next = await reader.read();
    if (next.done) throw new Error(`the turn ended early: ${seen}`);
    seen += new TextDecoder().decode(next.value);
  }
  return {
    topic,
    async finish() {
      release.resolve();
      while (!(await reader.read()).done) { /* drain */ }
      model.stop(true);
    },
  };
}

test("a chat opened in the middle of its turn gets the turn so far, then the rest", async () => {
  const turn = await openTurn();
  const client = await connect();
  await client.next(ofType("turn:snapshot"));
  // The window declares what it shows, without the chat that is answering.
  client.send({ type: "subscribe", topicIds: [] });
  await settled(client);
  client.frames.splice(0);
  client.send({ type: "subscribe", topicIds: [turn.topic.id] });
  const catchup = await client.next(ofType("stream:catchup"));
  expect(catchup).toMatchObject({ topicId: turn.topic.id, sessionKey: turn.topic.sessionKey });
  expect(JSON.stringify(catchup)).toContain("resume-first");
  // The catch-up is ahead of the pong that was asked after it.
  await settled(client);
  await turn.finish();
  await client.next((f) => f.type === "stream:end" && f.topicId === turn.topic.id, 20_000);
  expect(JSON.stringify(client.frames)).toContain("resume-second");
  client.socket.close();
}, 60_000);

/** A device paired from the LAN and approved on this computer. */
async function pair(approval: Record<string, unknown> = {}): Promise<{ id: string; cookie: string }> {
  const asked = (await (await fetch(`${target.lanBase}/api/auth/pair/request`, { method: "POST" })).json()) as { requestId: string; claim: string };
  const approved = await fetch(`${target.base}/api/auth/pair/approve`, { method: "POST", headers: json, body: JSON.stringify({ requestId: asked.requestId, ...approval }) });
  const { deviceId } = (await approved.json()) as { deviceId: string };
  const status = await fetch(`${target.lanBase}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
  return { id: deviceId, cookie: status.headers.getSetCookie()[0]!.split(";")[0]! };
}

describe.skipIf(!lanNeeded)("a guest's socket", () => {
  test("is greeted without the owner's state, is read-only, and gets a turn of a shared chat alone", async () => {
    const guest = await pair({ personName: "Socket guest" });
    const turn = await openTurn();
    const owner = await connect();
    const socket = new WebSocket(`${target.lanBase!.replace("http", "ws")}/ws`, { headers: { cookie: guest.cookie } } as unknown as string[]);
    const theirs = await client(socket);
    await theirs.next(ofType("turn:snapshot")).catch(() => {});
    await settled(theirs);
    const types = () => theirs.frames.map((f) => f?.type);
    expect(types()).toContain("welcome");
    for (const kept of ["ui-state:init", "providers:snapshot", "attention:init", "stream:catchup"]) expect(types()).not.toContain(kept);

    // What it types, and the window it names, reach nobody.
    owner.send({ type: "focus", topicId: turn.topic.id });
    await settled(owner);
    theirs.send({ type: "typing", topicId: turn.topic.id, text: "from the guest" });
    theirs.send({ type: "presence:announce", windowId: "guest-window", topicIds: [] });
    await settled(theirs);
    await settled(owner);
    expect(JSON.stringify(owner.frames)).not.toContain("from the guest");
    expect(JSON.stringify(owner.frames)).not.toContain("guest-window");

    // A chat not shared with it: naming it buys nothing.
    theirs.send({ type: "subscribe", topicIds: [] });
    theirs.send({ type: "subscribe", topicIds: [turn.topic.id] });
    await settled(theirs);
    expect(types()).not.toContain("stream:catchup");

    const shared = await fetch(`${target.base}/api/auth/shares`, { method: "POST", headers: json, body: JSON.stringify({ resourceType: "topic", resourceId: turn.topic.id, deviceId: guest.id }) });
    expect(shared.status).toBe(200);
    theirs.send({ type: "subscribe", topicIds: [] });
    theirs.send({ type: "subscribe", topicIds: [turn.topic.id] });
    expect(JSON.stringify(await theirs.next(ofType("stream:catchup")))).toContain("resume-first");

    await turn.finish();
    owner.socket.close();
    theirs.socket.close();
  }, 60_000);
});

interface Wire { opcode: number; compressed: boolean; payload: Buffer }

/** A socket read byte by byte: what the frames look like on the wire, and a reader that can stop. */
async function rawSocket(options: { base?: string; headers?: string[] } = {}) {
  const url = new URL(options.base ?? target.base);
  const socket: Socket = tcpConnect(Number(url.port), url.hostname);
  let pending: Buffer = Buffer.alloc(0);
  let head = "";
  const frames: Wire[] = [];
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk as Buffer]);
    if (!head) {
      const end = pending.indexOf("\r\n\r\n");
      if (end < 0) return;
      head = pending.subarray(0, end).toString();
      pending = pending.subarray(end + 4);
    }
    for (;;) {
      if (pending.length < 2) return;
      let length = pending[1]! & 0x7f;
      let at = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        length = Number(pending.readBigUInt64BE(2));
        at = 10;
      }
      if (pending.length < at + length) return;
      frames.push({ opcode: pending[0]! & 0x0f, compressed: (pending[0]! & 0x40) !== 0, payload: Buffer.from(pending.subarray(at, at + length)) });
      pending = pending.subarray(at + length);
    }
  });
  socket.write(["GET /ws HTTP/1.1", `Host: ${url.host}`, "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13", ...(options.headers ?? []), "", ""].join("\r\n"));
  const text = (frame: Wire) => (frame.compressed ? inflateRawSync(Buffer.concat([frame.payload, Buffer.from([0, 0, 0xff, 0xff])]), { finishFlush: 2 }) : frame.payload).toString();
  const until = async (match: () => boolean, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!match()) {
      if (Date.now() > deadline) throw new Error(`not seen; head: ${head}; frames: ${frames.length}`);
      await Bun.sleep(10);
    }
  };
  await until(() => head !== "");
  return {
    socket,
    frames,
    head: () => head,
    text,
    until,
    send(frame: unknown) {
      const payload = Buffer.from(JSON.stringify(frame));
      expect(payload.length).toBeLessThan(126);
      // A zero mask: legal, and the payload stays as it is.
      socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length, 0, 0, 0, 0]), payload]));
    },
    has: (type: string) => frames.some((f) => f.opcode === 1 && text(f).startsWith(`{"type":"${type}"`)),
    close: () => socket.destroy(),
  };
}

const OFFER = "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits";

describe("per-message compression", () => {
  test("is negotiated without context takeover, and loopback stays raw", async () => {
    const raw = await rawSocket({ headers: [OFFER] });
    expect(raw.head().toLowerCase()).toContain("sec-websocket-extensions: permessage-deflate; client_no_context_takeover; server_no_context_takeover");
    await raw.until(() => raw.has("ui-state:init"));
    expect(raw.frames.filter((f) => f.compressed)).toEqual([]);
    raw.close();
  });

  const expectNoCompression = async (headers: string[]) => {
    const raw = await rawSocket({ headers });
    expect(raw.head()).toStartWith("HTTP/1.1 101");
    expect(raw.head().toLowerCase()).not.toContain("sec-websocket-extensions");
    raw.close();
  };

  test("is not negotiated unasked", () => expectNoCompression([]));

  // Bun accepts the offer anyway: the refusal is asserted only where this server holds the socket.
  test.skipIf(!process.env.TOPICS_CONTRACT_SERVER_CMD?.match(/TOPICS_RUST_SLICES=(hub|all)|TOPICS_RUST_SOLO=1/))(
    "is not negotiated with a client that asks for a smaller server window",
    () => expectNoCompression(["Sec-WebSocket-Extensions: permessage-deflate; server_max_window_bits=10"]),
  );

  test.skipIf(!lanNeeded)("over the LAN compresses what is over one packet, frame by frame, and nothing for WebKit", async () => {
    const owner = await pair();
    // Enough chats for the greeting to be worth compressing.
    const big = { type: "presence:announce", windowId: "w".repeat(20), topicIds: [] };
    for (const agent of ["contract", "Mozilla/5.0 (iPhone; contract) AppleWebKit/605.1.15"]) {
      const raw = await rawSocket({ base: target.lanBase!, headers: [OFFER, `Cookie: ${owner.cookie}`, `User-Agent: ${agent}`] });
      await raw.until(() => raw.has("turn:snapshot"));
      raw.send(big);
      raw.send({ type: "ping" });
      await raw.until(() => raw.has("pong"));
      const data = raw.frames.filter((f) => f.opcode === 1);
      if (agent === "contract") {
        expect(data.some((f) => f.compressed)).toBe(true);
        for (const frame of data) {
          const size = Buffer.byteLength(raw.text(frame));
          if (frame.compressed) expect(size).toBeGreaterThan(1000);
          else expect(size).toBeLessThan(3000);
        }
      } else {
        expect(data.filter((f) => f.compressed)).toEqual([]);
      }
      raw.close();
    }
  });
});

/** Memory of the server and of whatever it runs behind itself. */
function serverMemory(): number {
  const table = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,rss="]).stdout.toString().trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number) as [number, number, number]);
  const mine = new Set([target.pid]);
  for (let grown = true; grown;) {
    grown = false;
    for (const [pid, parent] of table) if (mine.has(parent) && !mine.has(pid)) { mine.add(pid); grown = true; }
  }
  return table.reduce((sum, [pid, , rss]) => sum + (mine.has(pid) ? rss * 1024 : 0), 0);
}

/**
 * What the server still holds, not what it was about to give back: the lowest of
 * the readings of three seconds. A single one swung from -29 to 79 MB on the same
 * code, because the collector had not run yet; a queue without a bound never drops.
 */
async function keptMemory(): Promise<number> {
  let least = serverMemory();
  for (let i = 0; i < 12; i++) {
    await Bun.sleep(250);
    least = Math.min(least, serverMemory());
  }
  return least;
}

test("a client that stops reading is owed a bounded amount, and the others keep their pace", async () => {
  const FRAMES = 200;
  const text = "s".repeat(512 * 1024);
  const [sender, reader] = [await connect(), await connect()];
  const stuck = await rawSocket();
  for (const c of [reader, stuck]) c.send({ type: "focus", topicId: "slow" });
  await settled(reader);
  stuck.send({ type: "ping" });
  await stuck.until(() => stuck.has("pong"));
  let got = 0;
  reader.socket.onmessage = (event) => { if (String(event.data).startsWith('{"type":"typing"')) got++; };

  /** One frame at a time, the next when the reader has it: the time of each is the delay it saw. */
  const round = async (frames: number) => {
    const times: number[] = [];
    for (let i = 0; i < frames; i++) {
      const before = got;
      const sent = performance.now();
      sender.send({ type: "typing", topicId: "slow", text });
      while (got === before) {
        if (performance.now() - sent > 10_000) throw new Error(`frame ${i} never reached the reader`);
        await Bun.sleep(1);
      }
      times.push(performance.now() - sent);
    }
    return times.sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
  };

  const alone = await round(30);
  await Bun.sleep(500);
  stuck.socket.pause();
  // Two equal halves: a queue without a bound keeps growing in the second one.
  const beside = await round(FRAMES);
  const memory = await keptMemory();
  await round(FRAMES);
  let grown = (await keptMemory()) - memory;
  // Resident memory also steps up once, when the collector or the allocator
  // takes more of it. A queue without a bound goes on growing and a step does
  // not come back, so over the ceiling another half is sent and the two are
  // averaged.
  if (grown >= 75e6) {
    console.log(`[slow client] one half grew ${(grown / 1e6).toFixed(0)} MB, sending another`);
    await round(FRAMES);
    grown = ((await keptMemory()) - memory) / 2;
  }
  console.log(`[slow client] median per 512 KiB frame: ${alone.toFixed(1)} ms read by all, ${beside.toFixed(1)} ms with one stuck; server memory grew ${(grown / 1e6).toFixed(0)} MB over the second ${(FRAMES * text.length / 1e6).toFixed(0)} MB sent`);

  // Reading again, it gets what was held for it and not the rest.
  const already = stuck.frames.length;
  stuck.socket.resume();
  stuck.send({ type: "ping" });
  await Bun.sleep(3000);
  expect(stuck.frames.length - already).toBeLessThan(FRAMES);
  expect(beside).toBeLessThan(alone * 4 + 20);
  // Some 100 MB went by: a queue without a bound would have kept them.
  expect(grown).toBeLessThan(75e6);
  for (const c of [sender, reader]) c.socket.close();
  stuck.close();
}, 120_000);

async function output(client: Client, text: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!client.raw.join("").includes(text)) {
    if (Date.now() > deadline) throw new Error(`no output: ${client.raw.join("").slice(-400)}`);
    await Bun.sleep(100);
  }
}

describe("terminal socket", () => {
  test("replays, then carries keystrokes and output", async () => {
    const client = await connect(`/ws/terminal/${await openShell(target)}`);
    await client.next(ofType("replay-end"), 20_000);
    client.socket.send("echo contract-$((6*7))\r");
    await output(client, "contract-42");
    client.socket.close();
  }, 60_000);

  test("takes keystrokes in a binary frame, and replays the scrollback in one", async () => {
    const id = await openShell(target);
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
