/**
 * The app sockets held by the Rust server in front (`native/server-hub`).
 *
 * The front owns the connection: handshake, framing, compression, heartbeat and
 * the bounded queue of each client. This process keeps a mirror of every socket
 * and runs on it the handlers it runs on its own, so the greeting, the fan-out
 * filters and the guest rules are the same code with and without the front.
 *
 * The two talk on one WebSocket. A record is a JSON header line followed by the
 * payload. A frame for many windows is sent once, with the list of them.
 *
 * SECURITY: the identity of a socket is stamped when this process admits it, and
 * the front says `open` only later, after the client has its 101. So the socket
 * is in `deviceSockets` from the admission on: a revocation or a change of role
 * in between must find it, as it finds a socket Bun upgraded itself.
 */
import type { ServerWebSocket } from "bun";
import type { OutboundMessage } from "../../shared/ws-outbound";
import type { WSData } from "../types";
import { cameThroughFront } from "./front-channel";
import { isGuestSocketData } from "./grants";
import { upgradeWebSocket } from "./ws-upgrade";

/** Marks the answer to an upgrade request as an admission, not a page. */
const ADMIT_HEADER = "x-topics-front-hub";

/** The data of the channel itself, to tell it from the sockets of the app. */
export interface FrontHubChannelData { frontHubChannel: true }

type Socket = ServerWebSocket<WSData>;

export interface FrontHubHandlers {
  open(ws: Socket): void;
  message(ws: Socket, message: string | Buffer): void;
  close(ws: Socket, code: number, reason: string): void;
  pong(ws: Socket): void;
}

export interface FrontHubPublish {
  broadcast(message: OutboundMessage, exclude?: Socket): void;
  broadcastToAll(message: OutboundMessage): void;
  broadcastToTopic(topicId: string, message: OutboundMessage, exclude?: Socket): void;
}

/** Where the channel writes: `send` of the channel's socket. */
export interface ChannelSink {
  send(record: string): unknown;
}

let channel: ChannelSink | null = null;
const mirrors = new Map<string, MirrorSocket>();
/** Admitted here, not yet opened by the front. */
const admitted = new Map<string, MirrorSocket>();
/** `ctx.deviceSockets`: the set a revocation walks. */
let revocable = new Set<Socket>();
/** An admission the front never opened nor gave back is forgotten after this. */
const ADMISSION_TTL_MS = 60_000;
/** Frames waiting for the end of the tick: equal ones in a row go out once. */
let pending: Array<{ payload: string; compress: boolean; ids: string[] }> = [];

function flush(): void {
  const batch = pending;
  pending = [];
  for (const { payload, compress, ids } of batch) channel?.send(`${JSON.stringify(["send", ids, compress])}\n${payload}`);
}

function record(header: unknown[]): void {
  flush();
  channel?.send(`${JSON.stringify(header)}\n`);
}

/** A socket of the front, as the handlers and the fan-outs see it. */
class MirrorSocket {
  /** Its heartbeat is the front's: the timer here leaves it alone. */
  readonly mirrored = true;
  readyState = 1;
  private toldGuest: boolean;
  /** Closed before the front opened it: it is never greeted nor heard. */
  refused: { code: number; reason: string } | null = null;
  readonly admittedAt = Date.now();

  constructor(readonly data: WSData) {
    this.toldGuest = isGuestSocketData(data);
  }

  send(payload: string | Buffer, compress = false): number {
    if (this.readyState !== 1) return 0;
    const guest = isGuestSocketData(this.data);
    // The front needs it to say what this window may send.
    if (guest !== this.toldGuest) {
      this.toldGuest = guest;
      record(["guest", this.data.id, guest]);
    }
    const text = typeof payload === "string" ? payload : payload.toString();
    const last = pending[pending.length - 1];
    if (last && last.payload === text && last.compress === compress) last.ids.push(this.data.id);
    else {
      if (pending.length === 0) queueMicrotask(flush);
      pending.push({ payload: text, compress, ids: [this.data.id] });
    }
    return text.length;
  }

  ping(): void {}

  getBufferedAmount(): number {
    return 0;
  }

  /** The close handler runs when the front reports the socket gone. */
  close(code = 1000, reason = ""): void {
    if (this.readyState !== 1) return;
    this.readyState = 2;
    // The front may not hold the socket yet: the close leaves with its `open`.
    if (admitted.has(this.data.id)) this.refused = { code, reason };
    else record(["close", this.data.id, code, reason]);
  }
}

/** Takes an admission out of the pending ones and out of the revocable set. */
function forget(id: string): void {
  const mirror = admitted.get(id);
  if (!mirror) return;
  admitted.delete(id);
  revocable.delete(mirror as unknown as Socket);
}

/** Registers a socket in the same step that admits it. */
function expectOpen(data: WSData): void {
  const mirror = new MirrorSocket(data);
  for (const [id, stale] of admitted) if (mirror.admittedAt - stale.admittedAt > ADMISSION_TTL_MS) forget(id);
  admitted.set(data.id, mirror);
  revocable.add(mirror as unknown as Socket);
}

export function isMirroredSocket(ws: object): boolean {
  return (ws as { mirrored?: boolean }).mirrored === true;
}

/** What the front's `upgrade_key` asks of a request, so both agree on what is admitted. */
function isUpgrade(req: Request): boolean {
  return req.method === "GET"
    && req.headers.get("upgrade")?.toLowerCase() === "websocket"
    && req.headers.get("sec-websocket-version") === "13"
    && req.headers.has("sec-websocket-key");
}

/**
 * `upgradeWebSocket`, except for an app socket the front holds: that one gets
 * the data the socket would have had, and the front upgrades it.
 */
export function upgradeOrAdmit(...[req, pathname, server, identity, remote]: Parameters<typeof upgradeWebSocket>): ReturnType<typeof upgradeWebSocket> {
  if (!channel || pathname !== "/ws" || !cameThroughFront(req) || !isUpgrade(req)) {
    return upgradeWebSocket(req, pathname, server, identity, remote);
  }
  let data: WSData | null = null;
  const capture = { upgrade: (_req: Request, options: { data: WSData }) => { data = options.data; return true; } };
  const refused = upgradeWebSocket(req, pathname, capture as never, identity, remote);
  if (refused !== undefined || !data) return refused;
  expectOpen(data);
  return new Response(JSON.stringify(data), { headers: { "content-type": "application/json", [ADMIT_HEADER]: "admit" } });
}

/** The front opens the channel, when slice `hub` is switched on there. `null` for any other request. */
export function answerFrontHub(req: Request, askedByFront: boolean, server: { upgrade(req: Request, options: { data: FrontHubChannelData }): boolean }): { response: Response | undefined } | null {
  if (!askedByFront) return null;
  if (server.upgrade(req, { data: { frontHubChannel: true } })) return { response: undefined };
  return { response: new Response("WebSocket upgrade failed", { status: 400 }) };
}

/** Wraps the socket handlers of the Bun server: records of the channel are handled here, the rest passes. */
export function createFrontHub(handlers: FrontHubHandlers, publish: FrontHubPublish, deviceSockets: Set<Socket>) {
  revocable = deviceSockets;
  let pieces: Buffer[] = [];

  function guarded(what: string, run: () => void): void {
    try {
      run();
    } catch (err) {
      console.error(`[hub] ${what} failed:`, err);
    }
  }

  /** The socket is gone at the front: the same teardown a socket of ours gets. */
  function drop(mirror: MirrorSocket, code: number, reason: string): void {
    mirrors.delete(mirror.data.id);
    mirror.readyState = 3;
    // Never opened here: nothing to tear down.
    if (mirror.refused) return;
    guarded("close", () => handlers.close(mirror as unknown as Socket, code, reason));
  }

  function dropAll(): void {
    pieces = [];
    pending = [];
    for (const id of [...admitted.keys()]) forget(id);
    for (const mirror of [...mirrors.values()]) drop(mirror, 1006, "");
  }

  function apply(bytes: Buffer): void {
    const split = bytes.indexOf(10);
    const header = JSON.parse(bytes.subarray(0, split).toString()) as [string, unknown?, unknown?, unknown?];
    const payload = bytes.subarray(split + 1);
    const [kind, a, b, c] = header;
    if (kind === "open") {
      const { id } = JSON.parse(payload.toString()) as WSData;
      const mirror = admitted.get(id);
      // Not admitted on this channel, or too long ago: its standing is unknown.
      if (!mirror) return record(["close", id, 1012, "admission expired"]);
      admitted.delete(id);
      mirrors.set(id, mirror);
      if (mirror.refused) {
        revocable.delete(mirror as unknown as Socket);
        return record(["close", id, mirror.refused.code, mirror.refused.reason]);
      }
      handlers.open(mirror as unknown as Socket);
      return;
    }
    if (kind === "publish") {
      const message = JSON.parse(payload.toString()) as OutboundMessage;
      const except = (id: string) => mirrors.get(id) as unknown as Socket | undefined;
      if (a === "focused") publish.broadcastToTopic(b as string, message, except(c as string));
      else if (a === "others") publish.broadcast(message, except(b as string));
      else publish.broadcastToAll(message);
      return;
    }
    const mirror = mirrors.get(a as string);
    // The front gave up on an admission whose upgrade failed.
    if (!mirror) return kind === "close" ? forget(a as string) : undefined;
    // A frame already on its way when the socket was closed does nothing.
    if (kind === "frame") { if (mirror.readyState === 1) handlers.message(mirror as unknown as Socket, payload.toString()); }
    else if (kind === "presence") mirror.data.presenceTopicIds = b as string[];
    else if (kind === "close") drop(mirror, b as number, c as string);
  }

  const isChannel = (ws: { data: unknown }): boolean => (ws.data as Partial<FrontHubChannelData>).frontHubChannel === true;

  return {
    open(ws: Socket): void {
      if (!isChannel(ws)) return handlers.open(ws);
      // A front taking over: the sockets of the one before are gone with it.
      dropAll();
      channel = ws as unknown as ChannelSink;
    },
    message(ws: Socket, message: string | Buffer): void {
      if (!isChannel(ws)) return handlers.message(ws, message);
      if (channel !== (ws as unknown as ChannelSink)) return;
      // One byte says whether more of the record follows.
      const bytes = Buffer.from(message as Buffer);
      pieces.push(bytes.subarray(1));
      if (bytes[0] === 1) return;
      const whole = Buffer.concat(pieces);
      pieces = [];
      guarded("record", () => apply(whole));
    },
    close(ws: Socket, code: number, reason: string): void {
      if (!isChannel(ws)) return handlers.close(ws, code, reason);
      if (channel !== (ws as unknown as ChannelSink)) return;
      channel = null;
      dropAll();
    },
    pong(ws: Socket): void {
      if (!isChannel(ws)) handlers.pong(ws);
    },
  };
}
