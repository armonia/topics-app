/**
 * The machine wire drops in the middle of a ranged download. Real Worker, real
 * Durable Object, real machine end (`creaProxyTubo`): only the wire is fake.
 *
 * @covers RELAY-E2E-15
 */
import { describe, expect, it } from "bun:test";
import worker from "./src/worker";
import { SessioneRelay } from "./src/relay-do";
import { creaProxyTubo } from "../server/services/relay-client";
import { leggiFramePayload } from "../shared/relay-protocol";

const FILE = new Uint8Array(1024 * 1024).map((_, i) => i % 251);
const SLICE = 256 * 1024;

/** What happens to the socket the object holds when the wire goes. */
type Drop = "close" | "error" | "silent";

class Wire {
  readyState: number = WebSocket.OPEN;
  /** Cut: nothing crosses any more, in either direction. */
  cut = false;
  deliver: (raw: string) => void = () => {};
  send(raw: string): void {
    if (!this.cut) setTimeout(() => this.deliver(raw), 0);
  }
  close(): void { this.cut = true; this.readyState = WebSocket.CLOSED; }
}

function durableObject() {
  const tags = new Map<Wire, string[]>();
  const values = new Map<string, unknown>();
  const state = {
    storage: {
      get: async <T>(k: string) => values.get(k) as T | undefined,
      put: async (k: string, v: unknown) => { values.set(k, v); },
    },
    acceptWebSocket: (ws: Wire, t: string[] = []) => { tags.set(ws, t); },
    getWebSockets: (tag?: string) => [...tags.keys()].filter((w) => !tag || tags.get(w)!.includes(tag)),
    getTags: (ws: Wire) => tags.get(ws) ?? [],
  };
  const object = new SessioneRelay(
    state as unknown as ConstructorParameters<typeof SessioneRelay>[0],
    undefined,
    { silentWireMs: 100 },
  );
  return { object, forget: (w: Wire) => tags.delete(w) };
}

/** `answerMs` is how long the machine takes to answer: slower than the silence
 *  threshold, the silence timer fires on a wire that is perfectly alive. */
function scene(answerMs = 0) {
  let current = durableObject();
  let wire: Wire;
  /** Response frames the machine may still send before the wire is cut. */
  let fuse: { frames: number; then: () => void } | null = null;
  const served: Array<{ method: string; replay: boolean }> = [];

  /** The machine attaches: a new thread and, as in the client, new sessions. */
  async function attach(): Promise<void> {
    const object = current.object;
    const mine = new Wire();
    const peer = new Wire();
    const globals = globalThis as unknown as { WebSocketPair?: unknown };
    const before = globals.WebSocketPair;
    globals.WebSocketPair = function () { return { 0: peer, 1: mine }; };
    try {
      await object.fetch(new Request("https://relay.test/x?ruolo=host", { headers: { upgrade: "websocket" } }));
    } finally {
      globals.WebSocketPair = before;
    }
    const proxy = creaProxyTubo({
      portaTunnel: 3334,
      invia: (sid, payload) => {
        if (mine.cut) return;
        const raw = JSON.stringify({ t: "to-guest", to: sid, payload });
        setTimeout(() => { if (!mine.cut) void object.webSocketMessage(mine as unknown as WebSocket, raw); }, 0);
        if (fuse && --fuse.frames === 0) { const f = fuse; fuse = null; f.then(); }
      },
      fetchLocale: (async (_url: unknown, init: RequestInit = {}) => {
        const headers = init.headers as Headers;
        served.push({ method: init.method ?? "GET", replay: headers.has("x-relay-replay") });
        if (answerMs) await new Promise((r) => setTimeout(r, answerMs));
        const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(headers.get("range") ?? "") ?? ["", "0", "0"];
        return new Response(FILE.slice(Number(a), Number(b) + 1), {
          status: 206, headers: { "content-range": `bytes ${a}-${b}/${FILE.length}` },
        });
      }) as unknown as typeof fetch,
    });
    mine.deliver = (raw) => {
      const m = JSON.parse(raw) as { t: string; to?: string; payload?: string; sessionId?: string };
      if (m.t === "guest-left") proxy.ospiteUscito(m.sessionId!);
      const frame = m.t === "to-guest" ? leggiFramePayload(m.payload!) : null;
      if (frame) proxy.riceviFrame(m.to!, frame);
    };
    wire = mine;
  }

  /** The wire goes, and 50 ms later the machine is back. */
  function drop(how: Drop): void {
    const dead = wire;
    const { object, forget } = current;
    dead.cut = true;
    if (how === "silent") {
      // The object is moved: the old instance keeps its pending requests and is
      // never told, the machine lands on a new one.
      current = durableObject();
    } else {
      setTimeout(async () => {
        if (how === "close") {
          dead.readyState = WebSocket.CLOSED;
          await object.webSocketClose(dead as unknown as WebSocket);
        } else {
          await object.webSocketError(dead as unknown as WebSocket);
        }
        forget(dead);
      }, 0);
    }
    setTimeout(() => void attach(), 50);
  }

  let failNext = false;
  const env = {
    SESSIONE: {
      idFromName: (name: string) => name,
      get: () => {
        const { object } = current;
        return {
          fetch: async (r: Request) => {
            if (failNext) { failNext = false; throw new Error("Durable Object reset"); }
            return object.fetch(r);
          },
        };
      },
    },
  } as unknown as Parameters<typeof worker.fetch>[1];
  const request = (init: RequestInit = {}) =>
    worker.fetch(new Request("https://relay.test/i/inst-1/media/clip.mp4", init), env);
  const slice = (i: number) => request({ headers: { range: `bytes=${i * SLICE}-${(i + 1) * SLICE - 1}` } });

  return {
    attach, drop, request, slice, served,
    failNextCall: () => { failNext = true; },
    cutAfter: (frames: number, how: Drop) => { fuse = { frames, then: () => drop(how) }; },
  };
}

async function download(s: ReturnType<typeof scene>): Promise<void> {
  for (let i = 0; i < FILE.length / SLICE; i++) {
    const started = Date.now();
    const res = await s.slice(i);
    expect(res.status).toBe(206);
    expect(res.headers.has("x-relay-wire-lost")).toBe(false);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(FILE.slice(i * SLICE, (i + 1) * SLICE));
    expect(Date.now() - started).toBeLessThan(1_000);
  }
}

describe("the machine wire drops mid-download", () => {
  for (const how of ["close", "error", "silent"] as const) {
    it(`every slice arrives when the relay sees: ${how}`, async () => {
      const s = scene();
      await s.attach();
      s.cutAfter(5, how); // inside the second slice
      await download(s);
      // The machine never learns that a request was a second attempt.
      expect(s.served.some((r) => r.replay)).toBe(false);
    });
  }

  // Silence fires first on a machine that is only slow: that attempt must not
  // be the one the real drop needs.
  for (const how of ["close", "error", "silent"] as const) {
    it(`a machine slower than the silence threshold, then: ${how}`, async () => {
      const s = scene(150); // the threshold here is 100 ms
      await s.attach();
      s.cutAfter(5, how);
      await download(s);
    });
  }

  it("a slice whose object throws is asked again", async () => {
    const s = scene();
    await s.attach();
    s.failNextCall();
    expect((await s.slice(0)).status).toBe(206);
  });

  it("a slice asked while the machine is away waits for it", async () => {
    const s = scene();
    await s.attach();
    s.drop("close");
    await new Promise((r) => setTimeout(r, 10));
    expect((await s.slice(0)).status).toBe(206);
  });

  it("a GET without a range fails at once when the machine drops", async () => {
    const s = scene();
    await s.attach();
    s.cutAfter(1, "close");
    const started = Date.now();
    const res = await s.request();
    expect(res.status).toBe(502);
    expect(res.headers.has("x-relay-wire-lost")).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(s.served).toHaveLength(1);
  });

  it("a POST fails at once and is never sent twice", async () => {
    const s = scene();
    await s.attach();
    s.cutAfter(1, "close");
    const started = Date.now();
    const res = await s.request({ method: "POST", body: "x" });
    expect(res.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(s.served.filter((r) => r.method === "POST")).toHaveLength(1);
  });
});
