/**
 * The bridge screenshot against SSRF, with a real Chromium (card 8094c6f1):
 * a redirect from a public host to loopback is not followed, and a name that
 * resolves to a private address is not loaded.
 *
 * The network is played: names resolve from a table, and the "public" address
 * is dialled to a local TLS server.
 *
 * @covers BROWSER-SSRF-02
 */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlaywrightShooter } from "./mac-bridge";

const heavyIt = process.env.TOPICS_HEAVY_TESTS === "1" ? it : it.skip;
const PUBLIC_IP = "93.184.216.34";

let dir: string;
let server: ReturnType<typeof Bun.serve>;
const hits: string[] = [];
const dialled: string[] = [];

const names: Record<string, string> = { "public.test": PUBLIC_IP, "inward.test": "127.0.0.1" };

async function shoot(url: string, out: string): Promise<void> {
  const take = createPlaywrightShooter({
    net: {
      resolve: async (host) => [names[host] ?? host],
      dial: (ip, port) => {
        dialled.push(ip);
        return net.connect({ host: ip === PUBLIC_IP ? "127.0.0.1" : ip, port });
      },
    },
    // The throwaway certificate of the local server is not one a browser trusts.
    launch: async (options) => (await import("playwright-core")).chromium.launch({
      ...options,
      // A machine whose Chromium build differs from playwright-core's names it here.
      executablePath: process.env.TOPICS_TEST_CHROMIUM || undefined,
      args: [...(options.args ?? []), "--ignore-certificate-errors"],
    }),
  });
  await take(url, out);
}

beforeAll(() => {
  if (process.env.TOPICS_HEAVY_TESTS !== "1") return;
  dir = mkdtempSync(join(tmpdir(), "mac-bridge-egress-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=public.test",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) },
    fetch(req) {
      const { pathname } = new URL(req.url);
      hits.push(pathname);
      if (pathname === "/redirect") return Response.redirect(`https://127.0.0.1:${server.port}/secret`, 302);
      return new Response(`<h1>${pathname}</h1>`, { headers: { "content-type": "text/html" } });
    },
  });
});

afterAll(() => {
  server?.stop(true);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

heavyIt("shoots a public page", async () => {
  const out = join(dir, "public.png");
  await shoot(`https://public.test:${server.port}/page`, out);
  expect(hits).toContain("/page");
  expect(existsSync(out)).toBe(true);
}, 60_000);

heavyIt("does not follow a 302 from a public address to loopback", async () => {
  hits.length = 0;
  dialled.length = 0;
  await shoot(`https://public.test:${server.port}/redirect`, join(dir, "redirect.png")).catch(() => {});
  expect(hits).toEqual(["/redirect"]);
  expect(dialled).not.toContain("127.0.0.1");
}, 60_000);

heavyIt("refuses a name that resolves to a private address", async () => {
  hits.length = 0;
  dialled.length = 0;
  const out = join(dir, "inward.png");
  await expect(shoot(`https://inward.test:${server.port}/secret`, out)).rejects.toThrow();
  expect(hits).toEqual([]);
  expect(dialled).toEqual([]);
  expect(existsSync(out)).toBe(false);
}, 60_000);
