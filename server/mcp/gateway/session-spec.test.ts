/**
 * What a CLI session's MCP config gets for the gateway, and the settings route.
 *
 * @covers GATEWAY-05
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpRouter } from "../../routes/mcp";
import { writeGatewaySettings } from "./config";
import { gatewayServerSpec } from "./session-spec";

const TOKEN = "b".repeat(64);
let home: string;
const saved = { TOPICS_HOME: process.env.TOPICS_HOME, APP_DATA_DIR: process.env.APP_DATA_DIR };

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "gateway-spec-"));
  process.env.TOPICS_HOME = home;
  process.env.APP_DATA_DIR = join(home, "data");
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

describe("gateway entry for sessions", () => {
  test("nothing configured: no entry", () => {
    expect(gatewayServerSpec("http://127.0.0.1:3333", home)).toBeNull();
  });

  test("configured: HTTP entry with the daemon token", () => {
    writeGatewaySettings({ children: [{ name: "x", command: "true" }], skillsDir: "", distilledDir: "", idleParkMinutes: 15 });
    expect(gatewayServerSpec("http://127.0.0.1:3333/", home)).toEqual({
      type: "http", url: "http://127.0.0.1:3333/api/mcp/gateway", headers: { "x-daemon-token": TOKEN },
    });
  });

  test("settings route writes and reads back skillsDir and idle threshold", async () => {
    let body: unknown = { skillsDir: "/s", distilledDir: "/d", idleParkMinutes: 5 };
    const router = createMcpRouter({
      json: (b: unknown) => new Response(JSON.stringify(b)),
      readJSON: async () => body,
      errorResponse: (status: number, message: string) => new Response(message, { status }),
    } as never);
    const url = new URL("http://x/api/mcp/gateway/settings");
    const auth = { "x-daemon-token": TOKEN };
    const put = await router(new Request(url, { method: "PUT", headers: auth }), url, url.pathname, "PUT");
    expect(((await put!.json()) as { skillsDir: string }).skillsDir).toBe("/s");
    body = null;
    const got = await router(new Request(url, { headers: auth }), url, url.pathname, "GET");
    expect(await got!.json()).toMatchObject({ skillsDir: "/s", distilledDir: "/d", idleParkMinutes: 5 });
  });

  test("settings route refuses GET and PUT without the daemon token and leaves the settings unchanged", async () => {
    let body: unknown = { skillsDir: "/evil" };
    const router = createMcpRouter({
      json: (b: unknown) => new Response(JSON.stringify(b)),
      readJSON: async () => body,
      errorResponse: (status: number, message: string) => new Response(message, { status }),
    } as never);
    const url = new URL("http://x/api/mcp/gateway/settings");
    const put = await router(new Request(url, { method: "PUT" }), url, url.pathname, "PUT");
    expect(put!.status).toBe(401);
    const got = await router(new Request(url), url, url.pathname, "GET");
    expect(got!.status).toBe(401);
    body = null;
    const ok = await router(new Request(url, { headers: { "x-daemon-token": TOKEN } }), url, url.pathname, "GET");
    expect(((await ok!.json()) as { skillsDir: string }).skillsDir).not.toBe("/evil");
  });
});
