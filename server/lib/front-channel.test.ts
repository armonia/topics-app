/**
 * @covers RUSTSRV-02
 */
import { expect, test } from "bun:test";
import { adoptFrontCaller, answerFrontGate, answerFrontPing, closeChannel, frontVerdict, openChannel, peerAddress, publicUrl } from "./front-channel";
import { isViaTunnel } from "./tunnel";

const loopback = { requestIP: () => ({ address: "127.0.0.1" }) };
const from = (headers: Record<string, string>) => new Request("http://topics.local/__front/ping", { headers });
const claim = (secret: string) => ({ "x-topics-front": secret, "x-topics-front-peer": "192.168.1.9", "x-topics-front-via": "tunnel", "x-topics-front-scheme": "https" });

test("the caller the front names is believed with the secret of this boot, and the headers are consumed", () => {
  const req = from(claim(openChannel()));
  adoptFrontCaller(req);
  expect(peerAddress(loopback, req)).toBe("192.168.1.9");
  expect(isViaTunnel(req)).toBe(true);
  expect(publicUrl(req).protocol).toBe("https:");
  expect([...req.headers.keys()].filter((name) => name.startsWith("x-topics-front"))).toEqual([]);
});

test("from anybody else it is ignored", () => {
  const stale = openChannel();
  openChannel();
  for (const presented of ["", "0".repeat(64), stale]) {
    const req = from(claim(presented));
    expect(answerFrontPing(req)).toBeNull();
    adoptFrontCaller(req);
    expect(peerAddress(loopback, req)).toBe("127.0.0.1");
    expect(isViaTunnel(req)).toBe(false);
    expect(publicUrl(req).protocol).toBe("http:");
  }
});

test("with no channel open nothing is believed, not even an empty secret", () => {
  closeChannel();
  const req = from(claim(""));
  adoptFrontCaller(req);
  expect(peerAddress(loopback, req)).toBe("127.0.0.1");
});

test("the front's own questions are answered, the requests it forwards are not", () => {
  const secret = openChannel();
  const info = () => ({ enabled: true, db: "db", stateFile: "state", authOff: false, allowedOrigins: "" });
  const gate = (url: string, headers: Record<string, string>) => answerFrontGate(new Request(url, { headers }), info);
  expect(answerFrontPing(from({ "x-topics-front": secret }))).not.toBeNull();
  expect(gate("http://topics.local/__front/gate", { "x-topics-front": secret })).not.toBeNull();
  // Forwarded: the front stamps the secret and the caller on everything it passes on.
  expect(answerFrontPing(from(claim(secret)))).toBeNull();
  expect(gate("http://topics.local/__front/gate", claim(secret))).toBeNull();
  expect(gate("http://topics.local/api/topics?x=/__front/gate", { "x-topics-front": secret })).toBeNull();
});

test("a verdict is believed with the secret only", () => {
  const verdict = JSON.stringify({ method: "GET", path: "/api/topics", db: "db", identity: null, refusal: null, touch: null, markNode: null });
  const secret = openChannel();
  for (const [presented, believed] of [[secret, true], ["guess", false]] as const) {
    const req = from({ ...claim(presented), "x-topics-front-gate": verdict });
    adoptFrontCaller(req);
    expect(frontVerdict(req) !== null).toBe(believed);
  }
});
