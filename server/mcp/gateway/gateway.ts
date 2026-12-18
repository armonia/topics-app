/**
 * The MCP gateway: one MCP server for a CLI session that mounts the configured
 * child servers on demand and proxies their tools as `<child>__<tool>`.
 *
 * ONE STATE PER PROCESS, shared by every session (like the native fleet): a
 * child is mounted once, whoever calls it. A child parked by the person or by
 * the idle sweep stays configured and comes back on the next call to one of its
 * tools, so a client holding an older tool list never hits a dead end.
 */
import { connectMcpServer, type McpConnection, type McpToolDescriptor } from "../../providers/native/mcp-client";
import {
  expandEnv, idleThresholdMs, readGatewaySettings, splitByPlatform, writeGatewaySettings,
  type GatewayChild, type GatewaySettings,
} from "./config";

export const GATEWAY_SEP = "__";

export interface GatewayToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface GatewayCallResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
}

/** A native tool the gateway serves itself (skills, distilled workflows). */
export interface GatewayNativeTool {
  list(settings: GatewaySettings): GatewayToolSpec[];
  call(name: string, args: Record<string, unknown>, settings: GatewaySettings): Promise<GatewayCallResult | null>;
}

interface Mounted {
  conn: McpConnection;
  tools: McpToolDescriptor[];
  lastUsedAt: number;
  inFlight: number;
}

export interface GatewayDeps {
  connect?: (name: string, def: Record<string, unknown>) => Promise<McpConnection>;
  now?: () => number;
  platform?: string;
  readSettings?: () => GatewaySettings;
  writeSettings?: (s: GatewaySettings) => void;
  builtins?: GatewayNativeTool[];
}

const text = (t: string, isError = false): GatewayCallResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

const META_TOOLS: GatewayToolSpec[] = [
  { name: "gateway_list", description: "List the configured child MCP servers, which are mounted, and their tools.", inputSchema: { type: "object", properties: {} } },
  {
    name: "gateway_mount",
    description: "Mount a child MCP server now (by configured name, or with a full definition: transport stdio|http, command/args/env or url/headers) and persist it in the gateway settings.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" }, transport: { type: "string", enum: ["stdio", "http", "sse"] },
        command: { type: "string" }, args: { type: "array", items: { type: "string" } },
        env: { type: "object" }, url: { type: "string" }, headers: { type: "object" },
      },
      required: ["name"],
    },
  },
  {
    name: "gateway_unmount",
    description: "Unmount a child. It stays configured and parked (mounted again by its next call); forget:true removes it from the settings.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, forget: { type: "boolean" } }, required: ["name"] },
  },
];

export class McpGateway {
  private readonly mounted = new Map<string, Mounted>();
  private readonly mounting = new Map<string, Promise<Mounted>>();
  private booted: Promise<void> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: GatewayDeps = {}) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }
  private settings(): GatewaySettings { return (this.deps.readSettings ?? readGatewaySettings)(); }
  private save(s: GatewaySettings): void { (this.deps.writeSettings ?? writeGatewaySettings)(s); }
  private connect(name: string, def: Record<string, unknown>): Promise<McpConnection> {
    return (this.deps.connect ?? ((n, d) => connectMcpServer(n, d)))(name, def);
  }

  /** Children that apply on this platform. */
  private active(s: GatewaySettings): GatewayChild[] {
    return splitByPlatform(s.children, this.deps.platform ?? process.platform).active;
  }

  /** Mount the children that are not parked, once, on the first use of the gateway. */
  boot(): Promise<void> {
    this.booted ??= (async () => {
      const s = this.settings();
      await Promise.all(this.active(s).filter((c) => c.autoMount !== false).map((c) => this.mountChild(c).catch(() => undefined)));
      const sweepMs = Math.max(1000, Math.min(60_000, (s.idleParkMinutes * 60_000) / 2 || 60_000));
      this.sweepTimer = setInterval(() => { void this.parkIdle(); }, sweepMs);
      this.sweepTimer.unref();
    })();
    return this.booted;
  }

  private childDef(c: GatewayChild): Record<string, unknown> {
    const d = expandEnv(c);
    const type = d.transport ?? (d.url ? "http" : "stdio");
    return { type, command: d.command, args: d.args, env: d.env, url: d.url, headers: d.headers };
  }

  /** One mount per name at a time: a caller asking for a child being mounted joins that mount. */
  private mountChild(c: GatewayChild): Promise<Mounted> {
    const live = this.mounted.get(c.name);
    if (live) return Promise.resolve(live);
    const running = this.mounting.get(c.name);
    if (running) return running;
    const p = (async () => {
      const conn = await this.connect(c.name, this.childDef(c));
      let tools: McpToolDescriptor[];
      try {
        tools = await conn.listTools();
      } catch (err) {
        conn.close();
        throw err;
      }
      const m: Mounted = { conn, tools: tools.filter((t) => t?.name), lastUsedAt: this.now(), inFlight: 0 };
      this.mounted.set(c.name, m);
      return m;
    })().finally(() => this.mounting.delete(c.name));
    this.mounting.set(c.name, p);
    return p;
  }

  private detach(name: string): void {
    const m = this.mounted.get(name);
    if (!m) return;
    this.mounted.delete(name);
    try { m.conn.close(); } catch { /* already gone */ }
  }

  /** Park the on-demand children idle for longer than their threshold; a call in flight is never cut. */
  async parkIdle(): Promise<string[]> {
    const s = this.settings();
    const parked: string[] = [];
    for (const c of s.children) {
      const m = this.mounted.get(c.name);
      if (!m || c.autoMount !== false || m.inFlight > 0) continue;
      const ms = idleThresholdMs(c, s.idleParkMinutes);
      if (ms > 0 && this.now() - m.lastUsedAt >= ms) {
        this.detach(c.name);
        parked.push(c.name);
      }
    }
    return parked;
  }

  async listTools(): Promise<GatewayToolSpec[]> {
    await this.boot();
    const s = this.settings();
    const out: GatewayToolSpec[] = [...META_TOOLS];
    for (const [name, m] of this.mounted) {
      for (const t of m.tools) {
        out.push({
          name: `${name}${GATEWAY_SEP}${t.name}`,
          description: t.description || `${t.name} (${name})`,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
        });
      }
    }
    for (const b of this.deps.builtins ?? []) out.push(...b.list(s));
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<GatewayCallResult> {
    await this.boot();
    if (name === "gateway_list") return this.metaList();
    if (name === "gateway_mount") return this.metaMount(args);
    if (name === "gateway_unmount") return this.metaUnmount(args);
    const s = this.settings();
    for (const b of this.deps.builtins ?? []) {
      const r = await b.call(name, args, s);
      if (r) return r;
    }
    const owner = this.active(s).find((c) => name.startsWith(`${c.name}${GATEWAY_SEP}`));
    if (!owner) return text(`Unknown tool: ${name}`, true);
    const original = name.slice(owner.name.length + GATEWAY_SEP.length);
    let m: Mounted;
    try {
      m = await this.mountChild(owner);
    } catch (err) {
      return text(`Error mounting ${owner.name}: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    m.inFlight++;
    try {
      const r = await m.conn.callTool(original, args);
      return { content: [{ type: "text", text: r.content }, ...(r.images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mediaType }))], ...(r.isError ? { isError: true } : {}) };
    } catch (err) {
      return text(`Proxy error (${owner.name}.${original}): ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      m.inFlight = Math.max(0, m.inFlight - 1);
      m.lastUsedAt = this.now();
    }
  }

  private metaList(): GatewayCallResult {
    const s = this.settings();
    const { active, excluded } = splitByPlatform(s.children, this.deps.platform ?? process.platform);
    const rows = active.map((c) => ({ name: c.name, mounted: this.mounted.has(c.name), tools: (this.mounted.get(c.name)?.tools ?? []).map((t) => `${c.name}${GATEWAY_SEP}${t.name}`) }));
    return text(JSON.stringify({ children: rows, notOnThisPlatform: excluded.map((c) => ({ name: c.name, reason: c.reason ?? "" })) }, null, 2));
  }

  private async metaMount(args: Record<string, unknown>): Promise<GatewayCallResult> {
    const name = typeof args.name === "string" ? args.name : "";
    if (!name) return text("name required", true);
    const s = this.settings();
    const given: Partial<GatewayChild> = {};
    for (const k of ["transport", "command", "args", "env", "url", "headers"] as const) if (args[k] !== undefined) (given as Record<string, unknown>)[k] = args[k];
    const existing = s.children.find((c) => c.name === name);
    if (!existing && !given.command && !given.url) return text(`'${name}' is not configured: pass transport and command or url`, true);
    const cfg: GatewayChild = { ...existing, name, ...given };
    if (splitByPlatform([cfg], this.deps.platform ?? process.platform).active.length === 0) return text(`'${name}' is not available on this platform: ${cfg.reason ?? "no reason given"}`, true);
    try {
      if (Object.keys(given).length > 0) this.detach(name);
      const m = await this.mountChild(cfg);
      this.save({ ...s, children: existing ? s.children.map((c) => (c.name === name ? cfg : c)) : [...s.children, cfg] });
      return text(JSON.stringify({ mounted: name, tools: m.tools.map((t) => `${name}${GATEWAY_SEP}${t.name}`) }, null, 2));
    } catch (err) {
      return text(`Error mounting: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }

  private metaUnmount(args: Record<string, unknown>): GatewayCallResult {
    const name = typeof args.name === "string" ? args.name : "";
    const s = this.settings();
    const found = this.mounted.has(name);
    this.detach(name);
    const configured = s.children.some((c) => c.name === name);
    if (configured) {
      this.save({ ...s, children: args.forget === true ? s.children.filter((c) => c.name !== name) : s.children.map((c) => (c.name === name ? { ...c, autoMount: false } : c)) });
    }
    return text(JSON.stringify({ unmounted: found ? name : null, found, parked: configured && args.forget !== true }, null, 2));
  }

  /** Close every child and stop the sweep (server shutdown, tests). */
  close(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const name of [...this.mounted.keys()]) this.detach(name);
    this.booted = null;
  }

  mountedNames(): string[] { return [...this.mounted.keys()]; }
}
