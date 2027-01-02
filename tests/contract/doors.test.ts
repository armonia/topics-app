/**
 * The other doors: TLS, the tunnel listeners and `Range` requests on files.
 * Rules, not golden values. A front that terminates TLS or forwards a tunnel
 * port must keep both the trust of the port and the scheme the client spoke.
 *
 * @covers RUSTSRV-01, RUSTSRV-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { join } from "node:path";
import { anyCertificate, freeTcpPort, startTarget, type Target } from "./target";

const lanNeeded = process.env.TOPICS_CONTRACT_NO_LAN !== "1";

describe("TLS and the tunnel ports", () => {
  let target: Target;
  let tunnel = 0;
  let tunnelHttp = 0;
  beforeAll(async () => {
    [tunnel, tunnelHttp] = [await freeTcpPort(), await freeTcpPort()];
    target = await startTarget({ lan: true, tls: true, env: { TOPICS_TUNNEL_PORT: String(tunnel), TOPICS_TUNNEL_HTTP_PORT: String(tunnelHttp) } });
  }, 120_000);
  afterAll(async () => { await target?.stop(); }, 60_000);

  const doors = () => [`https://127.0.0.1:${tunnel}`, `http://127.0.0.1:${tunnelHttp}`];

  test("this computer is the owner over TLS", async () => {
    expect((await fetch(`${target.base}/api/topics`, anyCertificate)).status).toBe(200);
    expect(await (await fetch(`${target.base}/api/auth/session`, anyCertificate)).json()).toMatchObject({ as: "loopback" });
  });

  test("what enters a tunnel port is not this computer, from loopback too", async () => {
    for (const door of doors()) {
      expect((await fetch(`${door}/api/topics`, anyCertificate)).status, door).toBe(401);
      const daemon = await fetch(`${door}/__daemon/healthz`, { ...anyCertificate, headers: { authorization: `Bearer ${target.daemonToken()}` } });
      expect(daemon.status, door).toBe(401);
      expect((await fetch(`${door}/`, anyCertificate)).status, door).toBe(200);
    }
  });

  test("a forwarded address is read on a tunnel port only", async () => {
    const headers = { "x-forwarded-for": "203.0.113.7" };
    const asked = (await (await fetch(`http://127.0.0.1:${tunnelHttp}/api/auth/pair/request`, { method: "POST", headers })).json()) as { requestId: string };
    const local = (await (await fetch(`${target.base}/api/auth/pair/request`, { ...anyCertificate, method: "POST", headers })).json()) as { requestId: string };
    const pending = (await (await fetch(`${target.base}/api/auth/pair/pending`, anyCertificate)).json()) as { requests: Array<{ id: string; ip: string }> };
    expect(pending.requests.find((r) => r.id === asked.requestId)?.ip).toBe("203.0.113.7");
    expect(pending.requests.find((r) => r.id === local.requestId)?.ip).toBe("127.0.0.1");
  });

  /** Pairs from `door` and returns the cookie line the server set there. */
  async function pairFrom(door: string): Promise<string> {
    const asked = (await (await fetch(`${door}/api/auth/pair/request`, { ...anyCertificate, method: "POST" })).json()) as { requestId: string; claim: string };
    await fetch(`${target.base}/api/auth/pair/approve`, { ...anyCertificate, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: asked.requestId }) });
    const status = await fetch(`${door}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`, anyCertificate);
    return status.headers.getSetCookie()[0] ?? "";
  }

  test("the session cookie is Secure where the client spoke TLS, and only there", async () => {
    expect(await pairFrom(doors()[0]!)).toContain("Secure");
    expect(await pairFrom(doors()[1]!)).not.toContain("Secure");
  });

  test("the app socket opens over TLS", async () => {
    const socket = new WebSocket(`${target.wsBase}/ws`, { tls: { rejectUnauthorized: false } } as unknown as string[]);
    const first = await new Promise<string>((done, fail) => {
      socket.onmessage = (event) => done(String(event.data));
      socket.onerror = () => fail(new Error("did not open"));
    });
    socket.close();
    expect(JSON.parse(first)).toBeObject();
  });

  describe.skipIf(!lanNeeded)("from the LAN", () => {
    test("is refused over TLS", async () => {
      // Not `fetch`: it would send an https call to a LAN address through the caller's HTTPS_PROXY.
      const status = await new Promise<number>((done, fail) => {
        get(`${target.lanBase}/api/topics`, { rejectUnauthorized: false }, (res) => { res.resume(); done(res.statusCode!); }).on("error", fail);
      });
      expect(status).toBe(401);
    });
    test("cannot reach a tunnel port", async () => {
      const host = new URL(target.lanBase!).hostname;
      await expect(fetch(`http://${host}:${tunnelHttp}/`)).rejects.toThrow();
    });
  });
});

describe("Range on files", () => {
  let target: Target;
  beforeAll(async () => {
    target = await startTarget({ lan: true });
    const downloads = join(target.appDataDir, "media/browser/downloads");
    mkdirSync(downloads, { recursive: true });
    writeFileSync(join(target.appDataDir, "media/clip.mp4"), "0123456789".repeat(100));
    writeFileSync(join(downloads, "page.html"), "<script>1</script>\n");
  }, 120_000);
  afterAll(async () => { await target?.stop(); }, 60_000);

  const slice = (path: string, range = "bytes=10-19", base = target.base) => fetch(base + path, { headers: { range } });

  test("a slice of a video, and what is past its end", async () => {
    const res = await slice("/media/clip.mp4");
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 10-19/1000");
    expect(await res.text()).toBe("0123456789");
    expect((await slice("/media/clip.mp4", "bytes=5000-")).status).toBe(416);
  });

  test("a slice of a download keeps the protections of the whole file", async () => {
    const path = "/media/browser/downloads/page.html";
    const whole = await fetch(target.base + path);
    const part = await slice(path, "bytes=0-3");
    expect(part.status).toBe(206);
    for (const name of ["content-type", "content-disposition", "content-security-policy", "x-content-type-options", "cache-control"]) {
      expect(part.headers.get(name), name).toBe(whole.headers.get(name));
    }
  });

  test.skipIf(!lanNeeded)("a slice asked from the LAN, not paired, is refused", async () => {
    expect((await slice("/media/clip.mp4", "bytes=0-3", target.lanBase!)).status).toBe(401);
  });
});
