/**
 * `GET  /api/tool-sources` → ToolSourcesResponse: every source of tools of the
 *       measured Claude Code session with its startup weight, the sessions of
 *       the last 30 days that called it (read from the incremental usage index,
 *       never computed here) and its lever (CTX-TOOLS-01).
 * `POST /api/tool-sources/park` { gateway, child, parked } → { ok, parked }:
 *       parks or mounts one child of a configured gateway.
 *
 * Deny rules and skill states are written by `/api/harness-startup/switch`:
 * one switch, one writer. A gateway is configuration, never a name in code:
 * `tool-sources.json` in the app data folder lists `{ server, url, listOp,
 * parkOp, mountOp }`. The gateway is called with `POST <url>` and a JSON body
 * `{ op }` (`{ op, child }` to park or mount); the list operation answers
 * `{ children: [{ name, parked }] }`.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { AppContext, RouteHandler } from "../types";
import { claudeConfigHome } from "../memory/stores";
import { CHARS_PER_TOKEN, measureTranscript } from "../context/startup";
import { ToolUsageIndex } from "../context/tool-usage";
import { isObject, readSettingsFile, settingsOf } from "./harness-startup";
import { resolveAppDataDir } from "../../scripts/lib/state/data-dir";
import { USAGE_WINDOW_DAYS, type ToolSource, type ToolSourcesResponse } from "../../shared/tool-sources";
import { skillState } from "../../shared/skill-state";
import type { Startup } from "../../shared/harness-startup";

export interface GatewayConfig {
  server: string;
  url: string;
  listOp: string;
  parkOp: string;
  mountOp: string;
}

export interface ToolSourcesConfig {
  gateways: GatewayConfig[];
  /** The on-demand tool catalog file of the agents. */
  catalogPath: string | null;
}

export interface ToolSourcesDeps {
  configHome: () => string;
  config: () => ToolSourcesConfig;
  index: ToolUsageIndex;
  fetch: typeof fetch;
  /** Starts the background scan; tests pass false and drive `index.scanRound()`. */
  background: boolean;
}

const OPAQUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[\w.-]+$/;
const SCAN_EVERY_MS = 60_000;
const GATEWAY_TIMEOUT_MS = 1500;
const CORE_TOOL_RULE = /^[A-Z][A-Za-z]+$/;

export function readToolSourcesConfig(file: string = join(resolveAppDataDir(), "tool-sources.json")): ToolSourcesConfig {
  const empty: ToolSourcesConfig = { gateways: [], catalogPath: null };
  try {
    if (!existsSync(file)) return empty;
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const gateways = (Array.isArray(raw.gateways) ? raw.gateways : []).flatMap((g): GatewayConfig[] => {
      const o = isObject(g) ? (g as Record<string, unknown>) : null;
      const str = (k: string) => (o && typeof o[k] === "string" ? (o[k] as string) : "");
      const gw = { server: str("server"), url: str("url"), listOp: str("listOp"), parkOp: str("parkOp"), mountOp: str("mountOp") };
      return NAME.test(gw.server) && /^https?:\/\//.test(gw.url) && gw.listOp && gw.parkOp && gw.mountOp ? [gw] : [];
    });
    return { gateways, catalogPath: typeof raw.catalogPath === "string" && raw.catalogPath ? raw.catalogPath : null };
  } catch {
    return empty;
  }
}

/** `mcp__<gateway>__<child>__<tool>` → `<child>`; a tool of the gateway itself has none. */
function childOf(gateway: string, tool: string): string | null {
  const parts = tool.slice(`mcp__${gateway}__`.length).split("__");
  return parts.length > 1 && parts[0] ? parts[0] : null;
}

export function createToolSourcesRouter(
  ctx: Pick<AppContext, "json" | "requestIdentity">,
  overrides: Partial<ToolSourcesDeps> = {},
): RouteHandler {
  const configHome = overrides.configHome ?? (() => claudeConfigHome());
  const deps: ToolSourcesDeps = {
    configHome,
    config: overrides.config ?? (() => readToolSourcesConfig()),
    index: overrides.index ?? new ToolUsageIndex(() => join(configHome(), "projects")),
    fetch: overrides.fetch ?? fetch,
    background: overrides.background ?? true,
  };

  if (deps.background) {
    const round = () => void deps.index.scanRound().catch(() => 0);
    // Low priority: the first round waits, and each later one is a short, capped batch.
    setTimeout(round, 5_000).unref?.();
    setInterval(round, SCAN_EVERY_MS).unref?.();
  }

  // The newest measured startup, kept while its transcript does not change.
  let weights: { path: string; mtimeMs: number; startup: Startup | null } | null = null;
  async function measuredStartup(): Promise<Startup | null> {
    for (const file of deps.index.newest(10)) {
      if (weights && weights.path === file.path && weights.mtimeMs === file.mtimeMs) {
        if (weights.startup) return weights.startup;
        continue;
      }
      const startup = await measureTranscript(file.path).catch(() => null);
      if (startup) {
        weights = { path: file.path, mtimeMs: file.mtimeMs, startup };
        return startup;
      }
    }
    return null;
  }

  async function gatewayCall(gw: GatewayConfig, body: Record<string, string>): Promise<unknown> {
    const res = await deps.fetch(gw.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`gateway answered ${res.status}`);
    return res.json();
  }

  /** The children a gateway reports, with their parked state; null when it does not answer. */
  async function gatewayChildren(gw: GatewayConfig): Promise<Map<string, boolean> | null> {
    try {
      const answer = (await gatewayCall(gw, { op: gw.listOp })) as { children?: { name?: unknown; parked?: unknown }[] };
      const out = new Map<string, boolean>();
      for (const c of answer.children ?? []) if (typeof c.name === "string" && NAME.test(c.name)) out.set(c.name, c.parked === true);
      return out;
    } catch {
      return null;
    }
  }

  async function sourcesResponse(): Promise<ToolSourcesResponse> {
    const config = deps.config();
    const gatewayNames = new Set(config.gateways.map((g) => g.server));
    const usage = deps.index.summary(gatewayNames);
    const startup = await measuredStartup();
    const { parsed } = readSettingsFile(join(deps.configHome(), "settings.json"));
    const settings = settingsOf(parsed);
    const deny = new Set(settings.deny);
    const sessionsOf = (id: string) => usage.counts.get(id) ?? 0;
    const sources: ToolSource[] = [];

    for (const layer of startup?.layers ?? []) {
      if (layer.kind === "tool-server") {
        const server = layer.id.slice("tools:".length);
        const gw = config.gateways.find((g) => g.server === server);
        if (gw) continue; // its children are rows of their own, below
        const opaque = OPAQUE_ID.test(server);
        sources.push({
          id: `server:${server}`,
          kind: opaque ? "connector" : "server",
          label: layer.label,
          tokens: layer.tokens,
          sessions: sessionsOf(`server:${server}`),
          lever: opaque ? { type: "external" } : { type: "deny", rule: `mcp__${server}`, on: !deny.has(`mcp__${server}`) },
        });
      } else if (layer.kind === "builtin-tools") {
        for (const item of layer.items ?? []) {
          sources.push({
            id: `builtin:${item.name}`,
            kind: "builtin",
            label: item.name,
            tokens: item.tokens,
            sessions: sessionsOf(`builtin:${item.name}`),
            ...(CORE_TOOL_RULE.test(item.name) ? { lever: { type: "deny" as const, rule: item.name, on: !deny.has(item.name) } } : {}),
          });
        }
      } else if (layer.kind === "skills") {
        for (const item of layer.items ?? []) {
          sources.push({
            id: `skill:${item.name}`,
            kind: "skill",
            label: item.name,
            tokens: item.tokens,
            sessions: sessionsOf(`skill:${item.name}`),
            lever: { type: "skill", skill: item.name, state: skillState(settings.skillOverrides[item.name]) },
          });
        }
      }
    }

    // A denied built-in tool or server is not in the measured session: it stays listed so it can be switched back on.
    for (const rule of deny) {
      const id = rule.startsWith("mcp__") ? `server:${rule.slice(5)}` : `builtin:${rule}`;
      if (rule.split("__").length > 2 || sources.some((s) => s.id === id) || gatewayNames.has(rule.slice(5))) continue;
      const opaque = rule.startsWith("mcp__") && OPAQUE_ID.test(rule.slice(5));
      if (opaque) continue;
      sources.push({ id, kind: rule.startsWith("mcp__") ? "server" : "builtin", label: rule.replace(/^mcp__/, ""), tokens: null, sessions: sessionsOf(id), lever: { type: "deny", rule, on: false } });
    }

    for (const gw of config.gateways) {
      const live = await gatewayChildren(gw);
      const measured = new Map<string, number>();
      for (const layer of startup?.layers ?? []) {
        if (layer.id !== `tools:${gw.server}`) continue;
        for (const item of layer.items ?? []) {
          const child = childOf(gw.server, item.name);
          if (child) measured.set(child, (measured.get(child) ?? 0) + item.tokens);
        }
      }
      for (const child of new Set([...measured.keys(), ...(live?.keys() ?? [])])) {
        const id = `child:${gw.server}/${child}`;
        sources.push({
          id,
          kind: "gateway-child",
          label: child,
          gateway: gw.server,
          tokens: measured.get(child) ?? null,
          sessions: sessionsOf(id),
          lever: { type: "park", gateway: gw.server, child, parked: live ? (live.get(child) ?? false) : null },
        });
      }
    }

    if (config.catalogPath) {
      try {
        const text = readFileSync(config.catalogPath, "utf8");
        sources.push({
          id: "catalog",
          kind: "catalog",
          label: config.catalogPath.split(/[\\/]/).filter(Boolean).at(-1) ?? config.catalogPath,
          tokens: Math.round(text.length / CHARS_PER_TOKEN.deferred),
          sessions: null,
          lever: { type: "on-request" },
          path: config.catalogPath,
        });
      } catch {
        // An unreadable catalog is simply not listed.
      }
    }

    sources.sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || a.label.localeCompare(b.label));
    return {
      windowDays: USAGE_WINDOW_DAYS,
      sessionsTotal: usage.sessions,
      scanPending: usage.pending,
      measuredSession: startup?.session ?? null,
      sources,
      settingsInvalid: !isObject(parsed),
    };
  }

  return async function toolSourcesRouter(req, _url, pathname, method) {
    if (!pathname.startsWith("/api/tool-sources")) return null;
    if (method === "GET" && pathname === "/api/tool-sources") return ctx.json(await sourcesResponse());

    if (method === "POST" && pathname === "/api/tool-sources/park") {
      if (ctx.requestIdentity?.(req)?.role === "guest") return ctx.json({ error: "guest_forbidden" }, 403);
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return ctx.json({ error: "invalid JSON body" }, 400);
      }
      const { gateway, child, parked } = body ?? {};
      if (typeof gateway !== "string" || typeof child !== "string" || !NAME.test(child) || typeof parked !== "boolean") {
        return ctx.json({ error: "expected { gateway, child, parked }" }, 400);
      }
      const gw = deps.config().gateways.find((g) => g.server === gateway);
      if (!gw) return ctx.json({ error: "unknown gateway" }, 404);
      try {
        await gatewayCall(gw, { op: parked ? gw.parkOp : gw.mountOp, child });
      } catch {
        return ctx.json({ error: "gateway did not answer" }, 502);
      }
      return ctx.json({ ok: true, parked });
    }
    return null;
  };
}
