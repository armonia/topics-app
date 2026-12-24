/**
 * @covers RUSTSRV-02
 */
import { expect, test } from "bun:test";
import { adoptFrontCaller, answerFrontPing, closeChannel, openChannel, peerAddress, publicUrl } from "./front-channel";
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
