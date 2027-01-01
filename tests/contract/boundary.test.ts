/**
 * The front door: who gets in, what the files answer, what a browser needs.
 * These are assertions and not golden values, because each one is a rule.
 *
 * The LAN cases are the trap of a server in front of another: a proxy that dials
 * the server behind it over loopback turns every phone into the owner.
 *
 * @covers RUSTSRV-01, RUSTSRV-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { request } from "node:http";
import { lanAddress, startTarget, type Target } from "./target";

let target: Target;
beforeAll(async () => { target = await startTarget({ lan: true }); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

/** A request with a Host header `fetch` would not let the caller choose. */
function raw(path: string, headers: Record<string, string>, method = "GET"): Promise<number> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port: target.port, path, method, headers }, (res) => {
      res.resume();
      done(res.statusCode!);
    });
    req.on("error", fail);
    req.end();
  });
}

const lanNeeded = process.env.TOPICS_CONTRACT_NO_LAN !== "1";

describe.skipIf(!lanNeeded)("a caller from the LAN, not paired", () => {
  test("the machine has an address to call from", () => {
    expect(lanAddress(), "no non-loopback IPv4: run with TOPICS_CONTRACT_NO_LAN=1 and report these cases as not measured").not.toBeNull();
  });
  for (const path of ["/api/topics", "/api/files?path=%2F", "/media/x", "/uploads/x"]) {
    test(`is refused on ${path}`, async () => {
      const res = await fetch(target.lanBase + path);
      expect(res.status).toBe(401);
    });
  }
  test("is told how to pair, by code", async () => {
    expect(await (await fetch(`${target.lanBase}/api/topics`)).json()).toMatchObject({ code: "device_not_paired" });
  });
  test("is refused on the daemon endpoints even with the token", async () => {
    const res = await fetch(`${target.lanBase}/__daemon/healthz`, { headers: { authorization: `Bearer ${target.daemonToken()}` } });
    expect(res.status).toBe(401);
  });
  test("cannot claim to be local with a forwarding header", async () => {
    const res = await fetch(`${target.lanBase}/api/topics`, { headers: { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1", forwarded: "for=127.0.0.1" } });
    expect(res.status).toBe(401);
  });
  test("cannot open the app socket", async () => {
    const socket = new WebSocket(`${target.lanBase!.replace("http", "ws")}/ws`);
    const opened = await new Promise<boolean>((done) => {
      socket.onopen = () => done(true);
      socket.onerror = () => done(false);
      socket.onclose = () => done(false);
    });
    socket.close();
    expect(opened).toBe(false);
  });
  test("gets the app shell, which needs no identity", async () => {
    expect((await fetch(`${target.lanBase}/`)).status).toBe(200);
  });
});

/**
 * A device of the LAN that pairs: the server behind a front must see the address
 * the device called from, not the one the front dials from.
 */
describe.skipIf(!lanNeeded)("the real caller, behind whatever is in front", () => {
  const forged = { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1", forwarded: "for=127.0.0.1" };
  let cookie = "";

  test("the owner sees the address of the device that asks to pair", async () => {
    const asked = (await (await fetch(`${target.lanBase}/api/auth/pair/request`, { method: "POST", headers: forged })).json()) as { requestId: string; claim: string };
    const pending = (await (await fetch(`${target.base}/api/auth/pair/pending`)).json()) as { requests: Array<{ id: string; ip: string }> };
    expect(pending.requests.find((r) => r.id === asked.requestId)?.ip).toBe(lanAddress()!);
    const approved = await fetch(`${target.base}/api/auth/pair/approve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: asked.requestId }) });
    expect(approved.status).toBe(200);
    const status = await fetch(`${target.lanBase}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
    const set = status.headers.getSetCookie();
    expect(set).toHaveLength(1);
    expect(set[0]!.replace(/=[^;]+/, "=<secret>")).toBe("topics_device=<secret>; HttpOnly; SameSite=Lax; Path=/; Max-Age=34560000");
    cookie = set[0]!.split(";")[0]!;
  });

  test("the paired device gets in as a device, never as this computer", async () => {
    expect(await (await fetch(`${target.lanBase}/api/auth/session`, { headers: { cookie, ...forged } })).json()).toMatchObject({ paired: true, as: "device" });
    expect((await fetch(`${target.lanBase}/api/topics`, { headers: { cookie } })).status).toBe(200);
    const list = (await (await fetch(`${target.base}/api/auth/devices`)).json()) as { devices: Array<{ firstIp: string }> };
    expect(list.devices.map((d) => d.firstIp)).toEqual([lanAddress()!]);
  });

  test("the paired device is answered compressed, this computer is not", async () => {
    // Only a body past one packet is compressed: the snapshot is that long once no provider is still loading.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const { providers } = (await (await fetch(`${target.base}/api/providers/snapshot`)).json()) as { providers: Array<{ status: string }> };
      if (!providers.some((p) => p.status === "loading")) break;
      expect(Date.now()).toBeLessThan(deadline);
      await Bun.sleep(100);
    }
    const res = await fetch(`${target.lanBase}/api/providers/snapshot`, { headers: { cookie, "accept-encoding": "gzip" }, decompress: false } as RequestInit);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toContain("Accept-Encoding");
    // The header alone would pass a front that sends a broken or a twice compressed body.
    expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await res.arrayBuffer()))))).toBeObject();
    const local = await fetch(`${target.base}/api/providers/snapshot`, { headers: { "accept-encoding": "gzip" }, decompress: false } as RequestInit);
    expect(local.headers.get("content-encoding")).toBeNull();
  });
});

describe("host and origin", () => {
  test("a rebound host name is refused", async () => {
    expect(await raw("/api/topics", { host: "attacker.example.com" })).toBe(403);
  });
  test("a foreign origin cannot write", async () => {
    const res = await fetch(`${target.base}/api/topics`, { method: "POST", headers: { origin: "https://attacker.example.com", "content-type": "application/json" }, body: `{"name":"x"}` });
    expect(res.status).toBe(403);
  });
  test("a foreign origin reads nothing it could use", async () => {
    const res = await fetch(`${target.base}/api/topics`, { headers: { origin: "https://attacker.example.com" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
  test("the desktop shell's preflight is answered", async () => {
    const res = await fetch(`${target.base}/api/topics`, { method: "OPTIONS", headers: { origin: "tauri://localhost", "access-control-request-method": "POST" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
  });
});

describe("daemon endpoints", () => {
  test("health with the token", async () => {
    const res = await fetch(`${target.base}/__daemon/healthz`, { headers: { authorization: `Bearer ${target.daemonToken()}` } });
    expect(res.status).toBe(200);
  });
  test("refused without it, and with a wrong one", async () => {
    expect((await fetch(`${target.base}/__daemon/healthz`)).status).toBe(401);
    expect((await fetch(`${target.base}/__daemon/healthz`, { headers: { authorization: `Bearer ${"0".repeat(64)}` } })).status).toBe(401);
  });
});

describe("files and routes", () => {
  test("the shell, on the root and on a client-side route", async () => {
    for (const path of ["/", "/some/client/route"]) {
      const res = await fetch(target.base + path, { headers: { accept: "text/html" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("shell");
    }
  });
  test("a bundle asset, with its type and its cache rule", async () => {
    const res = await fetch(`${target.base}/assets/index-C0ntract.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(res.headers.get("cache-control")).toContain("immutable");
  });
  test("HEAD answers what GET answers, without the body", async () => {
    for (const path of ["/", "/assets/index-C0ntract.js"]) {
      const [get, head] = await Promise.all([fetch(target.base + path), fetch(target.base + path, { method: "HEAD" })]);
      expect(head.status).toBe(get.status);
      expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
      expect(head.headers.get("content-length")).toBe(get.headers.get("content-length"));
    }
  });
  test("a missing asset is not the shell", async () => {
    expect((await fetch(`${target.base}/assets/gone-00000000.js`)).status).toBe(404);
  });
  test("an unknown API route is 404", async () => {
    const res = await fetch(`${target.base}/api/no-such-route`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Not Found");
  });
  test("an unchanged feed revalidates with 304", async () => {
    const first = await fetch(`${target.base}/api/all-boards/tasks`);
    const tag = first.headers.get("etag");
    expect(tag).not.toBeNull();
    const again = await fetch(`${target.base}/api/all-boards/tasks`, { headers: { "if-none-match": tag! } });
    expect(again.status).toBe(304);
  });
  test("loopback answers are not compressed", async () => {
    const res = await fetch(`${target.base}/api/app-settings`, { headers: { "accept-encoding": "gzip, br" } });
    expect(res.headers.get("content-encoding")).toBeNull();
  });
});
