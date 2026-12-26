/**
 * Behind the Rust front every socket is a loopback one: whether a request comes from
 * THIS computer is what the front says of its caller, also when the front decided
 * the access by itself. The files of this Mac open on that answer.
 *
 * @covers HOME-FILE-02 @covers RUSTSRV-02
 */
import { afterAll, expect, test } from "bun:test";
import { adoptFrontCaller, closeChannel, openChannel } from "../lib/front-channel";
import { cameFromThisMachine } from "../lib/tunnel";
import { createAccessGate } from "./access-gate";

const PATH = "/api/home-files/list";
const gate = createAccessGate({ corsAllowOrigin: () => "", ctx: { db: { filename: "db" } } as never, identityByRequest: new WeakMap() });
const socket = { requestIP: () => ({ address: "127.0.0.1" }) } as never;

function through(peer: string, secret: string, via = ""): boolean {
  const verdict = { method: "GET", path: PATH, db: "db", identity: null, refusal: null, touch: null, markNode: null };
  const req = new Request(`http://topics.local${PATH}`, {
    headers: { "x-topics-front": secret, "x-topics-front-peer": peer, "x-topics-front-via": via, "x-topics-front-gate": JSON.stringify(verdict) },
  });
  adoptFrontCaller(req);
  expect(gate(req, socket, PATH, "GET", true)).toBeUndefined();
  return cameFromThisMachine(req);
}
afterAll(() => closeChannel());

test("the caller the front names is this computer, a phone or the tunnel", () => {
  const secret = openChannel();
  expect(through("127.0.0.1", secret)).toBe(true);
  expect(through("192.168.1.9", secret)).toBe(false);
  expect(through("127.0.0.1", secret, "tunnel")).toBe(false);
});
