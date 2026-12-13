// @covers CTX-TOOLS-01
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ToolUsageIndex } from "../context/tool-usage";
import { createToolSourcesRouter, readToolSourcesConfig, type GatewayConfig, type ToolSourcesConfig } from "./tool-sources";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tool-sources-"));
  mkdirSync(join(root, "projects", "-work"), { recursive: true });
  writeFileSync(join(root, "settings.json"), JSON.stringify({ permissions: { deny: ["WebFetch"] }, skillOverrides: { docx: "name-only" } }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const GATEWAY: GatewayConfig = { server: "hub", url: "http://127.0.0.1:9/mgmt", listOp: "list", parkOp: "park", mountOp: "mount" };
const CONNECTOR = "0a1b2c3d-1111-2222-3333-444455556666";

const tool = (name: string) => ({ name, description: "x".repeat(300), input_schema: {} });

/** A session whose first request carried a heavy gateway child, a user server, a connector, two base tools and a skill listing. */
function writeSession(session: string, calls: string[] = []): void {
  const lines = [
    { type: "attachment", cwd: "/work", attachment: { type: "skill_listing", content: "- docx: Word files\n- pdf: PDF files\n" } },
    {
      type: "api-request-shape",
      shapeHash: "a",
      shape: {
        system: [{ type: "text", text: "harness" }],
        tools: [
          ...Array.from({ length: 6 }, (_, i) => tool(`mcp__hub__heavy__op${i}`)),
          tool("mcp__hub__mail__send"),
          tool("mcp__docs__search"),
          tool(`mcp__${CONNECTOR}__open`),
          tool("Bash"),
          tool("WebSearch"),
        ],
      },
    },
    { type: "api-request", id: "r", shapeHash: "a", timestamp: "2026-12-02T10:00:00.000Z", version: "2.1.334", params: { model: "m" }, tail: [] },
    { type: "assistant", requestRef: "r", message: { usage: { input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0 } } },
    ...calls.map((name) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } })),
  ];
  writeFileSync(join(root, "projects", "-work", `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

interface Harness {
  get: () => Promise<any>;
  park: (body: unknown, role?: "owner" | "guest") => Promise<{ status: number; data: any }>;
  index: ToolUsageIndex;
  gatewayCalls: any[];
}

function harness(config: ToolSourcesConfig, children: { name: string; parked: boolean }[] | null = []): Harness {
  const gatewayCalls: any[] = [];
  const index = new ToolUsageIndex(() => join(root, "projects"));
  let role: "owner" | "guest" = "owner";
  const router = createToolSourcesRouter(
    { json: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }), requestIdentity: () => ({ role, deviceId: null }) },
    {
      configHome: () => root,
      config: () => config,
      index,
      background: false,
      fetch: (async (_u: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        gatewayCalls.push(body);
        if (children === null) throw new Error("down");
        return new Response(JSON.stringify(body.op === "list" ? { children } : { ok: true }));
      }) as unknown as typeof fetch,
    },
  );
  const run = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://x${path}`);
    const res = (await router(new Request(url, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }) as never, url, url.pathname, method)) as Response;
    return { status: res.status, data: await res.json() };
  };
  return {
    get: async () => (await run("GET", "/api/tool-sources")).data,
    park: (body, r = "owner") => { role = r; return run("POST", "/api/tool-sources/park", body); },
    index,
    gatewayCalls,
  };
}

const byId = (data: any, id: string) => data.sources.find((s: any) => s.id === id);

describe("GET /api/tool-sources", () => {
  test("a heavy gateway child nobody calls: its weight, zero sessions in the window, the park lever", async () => {
    writeSession("s1", ["Bash", "mcp__hub__mail__send"]);
    writeSession("s2", ["Bash"]);
    const h = harness({ gateways: [GATEWAY], catalogPath: null }, [{ name: "heavy", parked: false }, { name: "mail", parked: false }]);
    await h.index.scanRound();
    const data = await h.get();
    expect(data.sessionsTotal).toBe(2);
    const heavy = byId(data, "child:hub/heavy");
    expect(heavy.tokens).toBeGreaterThan(byId(data, "child:hub/mail").tokens);
    expect(heavy.sessions).toBe(0);
    expect(heavy.lever).toEqual({ type: "park", gateway: "hub", child: "heavy", parked: false });
    expect(byId(data, "child:hub/mail").sessions).toBe(1);
    expect(byId(data, "builtin:Bash").sessions).toBe(2);
    // The gateway itself is not a row: its children are.
    expect(byId(data, "server:hub")).toBeUndefined();
  });

  test("every kind of source has its lever", async () => {
    writeSession("s1");
    const h = harness({ gateways: [GATEWAY], catalogPath: null });
    await h.index.scanRound();
    const data = await h.get();
    expect(byId(data, "server:docs").lever).toEqual({ type: "deny", rule: "mcp__docs", on: true });
    expect(byId(data, `server:${CONNECTOR}`).kind).toBe("connector");
    expect(byId(data, `server:${CONNECTOR}`).lever).toEqual({ type: "external" });
    expect(byId(data, "builtin:Bash").lever).toEqual({ type: "deny", rule: "Bash", on: true });
    expect(byId(data, "skill:docx").lever).toEqual({ type: "skill", skill: "docx", state: "name-only" });
    expect(byId(data, "skill:pdf").lever).toEqual({ type: "skill", skill: "pdf", state: "on" });
  });

  test("a denied tool the session did not load stays listed, off, so it can be switched back on", async () => {
    writeSession("s1");
    const h = harness({ gateways: [], catalogPath: null });
    await h.index.scanRound();
    expect(byId(await h.get(), "builtin:WebFetch")).toMatchObject({ tokens: null, lever: { type: "deny", rule: "WebFetch", on: false } });
  });

  test("no gateway configured: no child rows and no name of a gateway anywhere", async () => {
    writeSession("s1");
    const h = harness({ gateways: [], catalogPath: null });
    await h.index.scanRound();
    const data = await h.get();
    expect(data.sources.some((s: any) => s.kind === "gateway-child")).toBe(false);
    expect(byId(data, "server:hub").lever.type).toBe("deny");
    expect(h.gatewayCalls).toHaveLength(0);
  });

  test("a gateway that does not answer leaves the state unknown, not parked", async () => {
    writeSession("s1");
    const h = harness({ gateways: [GATEWAY], catalogPath: null }, null);
    await h.index.scanRound();
    expect(byId(await h.get(), "child:hub/heavy").lever.parked).toBeNull();
  });

  test("a parked child the session no longer loads stays listed with its state", async () => {
    writeSession("s1");
    const h = harness({ gateways: [GATEWAY], catalogPath: null }, [{ name: "heavy", parked: false }, { name: "mail", parked: false }, { name: "archive", parked: true }]);
    await h.index.scanRound();
    expect(byId(await h.get(), "child:hub/archive")).toMatchObject({ tokens: null, lever: { parked: true } });
  });

  test("the catalog file is shown with the weight it would have if loaded, read on request", async () => {
    writeSession("s1");
    const catalog = join(root, "TOOLS.md");
    writeFileSync(catalog, "x".repeat(4100));
    const h = harness({ gateways: [], catalogPath: catalog });
    await h.index.scanRound();
    expect(byId(await h.get(), "catalog")).toMatchObject({ kind: "catalog", tokens: 2000, sessions: null, lever: { type: "on-request" } });
  });

  test("the request reads the cache: a session scanned later shows up only after a round", async () => {
    writeSession("s1", ["Bash"]);
    const h = harness({ gateways: [], catalogPath: null });
    const before = await h.get();
    expect(before.sessionsTotal).toBe(0);
    await h.index.scanRound();
    expect((await h.get()).sessionsTotal).toBe(1);
  });
});

describe("POST /api/tool-sources/park", () => {
  test("parks and mounts through the configured operations", async () => {
    const h = harness({ gateways: [GATEWAY], catalogPath: null });
    expect((await h.park({ gateway: "hub", child: "heavy", parked: true })).data).toEqual({ ok: true, parked: true });
    await h.park({ gateway: "hub", child: "heavy", parked: false });
    expect(h.gatewayCalls).toEqual([{ op: "park", child: "heavy" }, { op: "mount", child: "heavy" }]);
  });

  test("an unknown gateway, a bad body, a guest and a silent gateway are refused", async () => {
    const h = harness({ gateways: [GATEWAY], catalogPath: null });
    expect((await h.park({ gateway: "other", child: "x", parked: true })).status).toBe(404);
    expect((await h.park({ gateway: "hub", child: "../x", parked: true })).status).toBe(400);
    expect((await h.park({ gateway: "hub", child: "x", parked: true }, "guest")).status).toBe(403);
    expect(h.gatewayCalls).toHaveLength(0);
    const down = harness({ gateways: [GATEWAY], catalogPath: null }, null);
    expect((await down.park({ gateway: "hub", child: "x", parked: true })).status).toBe(502);
  });
});

describe("readToolSourcesConfig", () => {
  test("a missing or broken file is no gateway and no catalog; an incomplete gateway is dropped", () => {
    expect(readToolSourcesConfig(join(root, "none.json"))).toEqual({ gateways: [], catalogPath: null });
    writeFileSync(join(root, "bad.json"), "{");
    expect(readToolSourcesConfig(join(root, "bad.json"))).toEqual({ gateways: [], catalogPath: null });
    writeFileSync(join(root, "c.json"), JSON.stringify({ gateways: [GATEWAY, { server: "x", url: "http://h" }], catalogPath: "/t.md" }));
    expect(readToolSourcesConfig(join(root, "c.json"))).toEqual({ gateways: [GATEWAY], catalogPath: "/t.md" });
  });
});
