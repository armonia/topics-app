/**
 * The gateway through its real entry point: the `/api/mcp/gateway` route of the
 * MCP router, with a real stdio child process and settings on disk.
 *
 * @covers GATEWAY-01
 * @covers GATEWAY-02
 * @covers GATEWAY-03
 * @covers GATEWAY-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpRouter } from "../../routes/mcp";
import { McpGateway } from "./gateway";
import { gatewayNativeTools } from "./builtins";
import { closeGateway } from "./index";
import { readGatewaySettings, splitByPlatform, writeGatewaySettings } from "./config";

const TOKEN = "a".repeat(64);
const FIXTURE = join(import.meta.dir, "fake-child.fixture.ts");
let home: string;
const saved = { TOPICS_HOME: process.env.TOPICS_HOME, TOPICS_DATA_DIR: process.env.TOPICS_DATA_DIR };

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "gateway-test-"));
  process.env.TOPICS_HOME = home;
  process.env.TOPICS_DATA_DIR = join(home, "data");
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
});
afterAll(() => {
  closeGateway();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

const router = createMcpRouter({
  json: (b: unknown) => new Response(JSON.stringify(b)),
  readJSON: async () => null,
  errorResponse: (status: number, message: string) => new Response(message, { status }),
} as never);

async function post(body: unknown, sid?: string, token: string | null = TOKEN): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (sid) headers["mcp-session-id"] = sid;
  const req = new Request("http://x/api/mcp/gateway", { method: "POST", headers, body: JSON.stringify(body) });
  return (await router(req, new URL(req.url), "/api/mcp/gateway", "POST")) as Response;
}

async function session(): Promise<string> {
  const r = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  return r.headers.get("mcp-session-id") as string;
}

type CallResult = { result: { content: Array<{ text: string }>; isError?: boolean } };
const call = async (sid: string, name: string, args: Record<string, unknown> = {}) =>
  (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, sid)).json()) as CallResult;

describe("gateway endpoint", () => {
  test("refuses a caller without the daemon token", async () => {
    expect((await post({ jsonrpc: "2.0", id: 1, method: "initialize" }, undefined, null)).status).toBe(401);
  });

  test("an unknown session answers 404 with -32001", async () => {
    const r = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, "nope");
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: number } }).error.code).toBe(-32001);
  });

  test("empty by default: only the three meta tools", async () => {
    const sid = await session();
    const r = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, sid)).json()) as { result: { tools: Array<{ name: string }> } };
    expect(r.result.tools.map((t) => t.name)).toEqual(["gateway_list", "gateway_mount", "gateway_unmount"]);
  });

  test("gateway_mount mounts a stdio child, proxies its tool, persists it; unmount parks it and a call remounts it", async () => {
    const sid = await session();
    const m = await call(sid, "gateway_mount", { name: "fake", transport: "stdio", command: "bun", args: [FIXTURE] });
    expect(m.result.isError).toBeUndefined();
    expect(m.result.content[0].text).toContain("fake__echo");
    expect(readGatewaySettings().children.map((c) => c.name)).toEqual(["fake"]);
    expect((await call(sid, "fake__echo", { text: "hi" })).result.content[0].text).toBe("echo:hi");

    await call(sid, "gateway_unmount", { name: "fake" });
    expect(readGatewaySettings().children[0].autoMount).toBe(false);
    expect((await call(sid, "fake__echo", { text: "again" })).result.content[0].text).toBe("echo:again");

    await call(sid, "gateway_unmount", { name: "fake", forget: true });
    expect(readGatewaySettings().children).toEqual([]);
  });
});

describe("idle parking and platform filter", () => {
  test("a child mounted on demand parks after its idle threshold", async () => {
    let t = 1_000_000;
    let closed = 0;
    const settings = { children: [{ name: "c", transport: "stdio" as const, command: "x", autoMount: false }], skillsDir: "", distilledDir: "", idleParkMinutes: 15 };
    const gw = new McpGateway({
      now: () => t,
      readSettings: () => settings,
      writeSettings: () => {},
      connect: async () => ({ transport: "stdio", serverInfo: null, listChanged: false, listTools: async () => [{ name: "t" }], listPrompts: async () => [], callTool: async () => ({ content: "ok", isError: false }), close: () => { closed++; } }),
    });
    await gw.callTool("c__t", {});
    expect(gw.mountedNames()).toEqual(["c"]);
    t += 14 * 60_000;
    expect(await gw.parkIdle()).toEqual([]);
    t += 2 * 60_000;
    expect(await gw.parkIdle()).toEqual(["c"]);
    expect(closed).toBe(1);
    gw.close();
  });

  test("a child restricted to another platform is left out and stays in the file", () => {
    const children = [{ name: "mac", platforms: ["darwin"] }, { name: "any" }];
    expect(splitByPlatform(children, "linux")).toEqual({ active: [{ name: "any" }], excluded: [{ name: "mac", platforms: ["darwin"] }] });
    expect(splitByPlatform(children, "darwin").active).toHaveLength(2);
  });
});

describe("skills and distilled workflows", () => {
  test("skills_list/read/file and a distilled run, from the configured folders", async () => {
    const skills = join(home, "skills");
    mkdirSync(join(skills, "demo", "ref"), { recursive: true });
    writeFileSync(join(skills, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nBody");
    writeFileSync(join(skills, "demo", "ref", "a.txt"), "attached");
    const dist = join(home, "distilled", "hello");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "manifest.json"), JSON.stringify({ name: "hello", description: "says hello" }));
    writeFileSync(join(dist, "run"), "#!/bin/sh\ncat\n");
    chmodSync(join(dist, "run"), 0o755);
    writeGatewaySettings({ ...readGatewaySettings(), skillsDir: skills, distilledDir: join(home, "distilled") });

    const sid = await session();
    expect((await call(sid, "skills_list")).result.content[0].text).toContain("demo: Demo skill");
    expect((await call(sid, "skills_read", { name: "demo" })).result.content[0].text).toContain("a.txt (8 B)");
    expect((await call(sid, "skills_file", { name: "demo", path: "ref/a.txt" })).result.content[0].text).toBe("attached");
    expect((await call(sid, "skills_file", { name: "demo", path: "../../x" })).result.isError).toBe(true);
    expect((await call(sid, "distilled__hello", { a: 1 })).result.content[0].text).toBe('{"a":1}');
    expect(await gatewayNativeTools.call("nothing", {}, readGatewaySettings())).toBeNull();
  });
});
