/**
 * The sockets the Rust front holds, between the admission and the front's `open`:
 * the client already has its 101 there, and a revocation may land.
 *
<<<<<<< origin/topics/rust-port
 * @covers RUSTSRV-02
=======
 * @covers ORG-05
>>>>>>> refs/tmp/rv/84865fc7
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { WSData } from "../types";
import { adoptFrontCaller, closeChannel, openChannel } from "./front-channel";
import { createFrontHub, upgradeOrAdmit } from "./front-hub";

type Socket = ServerWebSocket<WSData>;

let records: string[] = [];
let opened: Socket[] = [];
let heard: string[] = [];
let closed: string[] = [];
let deviceSockets = new Set<Socket>();
let hub: ReturnType<typeof createFrontHub>;
let channel: Socket;

beforeEach(() => {
  records = [];
  opened = [];
  heard = [];
  closed = [];
  deviceSockets = new Set();
  const nothing = () => {};
  hub = createFrontHub({
    open: (ws) => { opened.push(ws); deviceSockets.add(ws); },
    message: (_ws, message) => void heard.push(String(message)),
    close: (ws) => { closed.push(ws.data.id); deviceSockets.delete(ws); },
    pong: nothing,
  }, { broadcast: nothing, broadcastToAll: nothing, broadcastToTopic: nothing }, deviceSockets);
  channel = { data: { frontHubChannel: true }, send: (record: string) => records.push(record.trim()) } as unknown as Socket;
  hub.open(channel);
});

afterEach(() => {
  hub.close(channel, 1000, "");
  closeChannel();
});

/** A record as the front writes it: one byte "no more pieces", header line, payload. */
function fromFront(header: unknown[], payload = ""): void {
  hub.message(channel, Buffer.concat([Buffer.from([0]), Buffer.from(`${JSON.stringify(header)}\n${payload}`)]));
}

/** The front's upgrade request for `deviceId`; returns the admission it gets back. */
async function admit(deviceId: string): Promise<{ id: string; text: string }> {
  const req = new Request("http://topics.local/ws", {
    headers: {
      "x-topics-front": openChannel(), "x-topics-front-peer": "192.168.1.9", "x-topics-front-via": "main", "x-topics-front-scheme": "http",
      upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
  });
  adoptFrontCaller(req);
  const identity = { deviceId, principal: null };
  const answer = upgradeOrAdmit(req, "/ws", { upgrade: () => false }, identity, true) as Response;
  const text = await answer.text();
  return { id: (JSON.parse(text) as WSData).id, text };
}

/** What `closeDeviceSockets` of `server/utils.ts` does. */
function closeDeviceSockets(deviceId: string): number {
  let count = 0;
  for (const ws of deviceSockets) {
    if (ws.data.deviceId !== deviceId) continue;
    ws.close(4003, "device revoked");
    count++;
  }
  return count;
}

test("a device that loses its rights before the front opens the socket is closed, and hears nothing", async () => {
  const { id, text } = await admit("phone");
  expect(closeDeviceSockets("phone")).toBe(1);
  // The front does not hold the socket yet: a close now would be lost.
  expect(records).toEqual([]);

  fromFront(["open"], text);
  expect(records).toEqual([JSON.stringify(["close", id, 4003, "device revoked"])]);
  expect(opened).toEqual([]);
  expect(deviceSockets.size).toBe(0);

  fromFront(["frame", id], `{"type":"focus"}`);
  fromFront(["close", id, 4003, "device revoked"]);
  expect(heard).toEqual([]);
  // It never opened, so there is nothing to tear down.
  expect(closed).toEqual([]);
});

test("after the open the close leaves at once, and a frame still in flight is dropped", async () => {
  const { id, text } = await admit("phone");
  fromFront(["open"], text);
  expect(opened.map((ws) => ws.data.id)).toEqual([id]);
  expect(closeDeviceSockets("phone")).toBe(1);
  expect(records).toEqual([JSON.stringify(["close", id, 4003, "device revoked"])]);
  fromFront(["frame", id], `{"type":"focus"}`);
  expect(heard).toEqual([]);
  fromFront(["close", id, 4003, "device revoked"]);
  expect(closed).toEqual([id]);
});

test("an admission the front gives back leaves nothing to revoke", async () => {
  const { id } = await admit("phone");
  fromFront(["close", id, 1006, ""]);
  expect(deviceSockets.size).toBe(0);
  expect(closed).toEqual([]);
});

test("an open with no admission of this channel is closed, not greeted", async () => {
  const { id, text } = await admit("phone");
  // A front taking over: what the one before was admitted to is gone.
  hub.open(channel);
  fromFront(["open"], text);
  expect(records).toEqual([JSON.stringify(["close", id, 1012, "admission expired"])]);
  expect(opened).toEqual([]);
  expect(deviceSockets.size).toBe(0);
});
