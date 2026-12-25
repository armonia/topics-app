/**
 * `GET /api/machines/overview` and `PUT /api/machines/providers/:id/token`.
 *
 * One row per machine Topics knows (this one, paired nodes, a permanent cloud
 * node), with the same gauges and a short history, so the tray and the
 * Processes view draw a node exactly like this computer. A machine a provider
 * adapter recognises also carries the provider's facts (cost, location, type).
 *
 * The history is kept in memory, one sample per read at most every
 * `SAMPLE_GAP_MS`: it is the shape of the last hours since the server started,
 * not a stored series.
 */
import os from "node:os";
import type { AppContext, RouteHandler } from "../types";
import type { MachineMetrics, MachineOverview, MachineOverviewRow, MachineSample } from "../../shared/machine-overview";
import { readLocalMetrics } from "../lib/machine-metrics";
import { nodeWorktreeDiskRoots } from "../services/worktree-root";
import { NODE_SESSION_COOKIE, readNodeToken } from "../services/node-client";
import { isCloudBaseUrl } from "../providers/claude-cloud/node";
import { readMachineAgents } from "../services/machine-agents";
import { chatsParkedOnQuestionAsync, PARKED_ASK_HOLD_MS } from "../lib/parked-asks";
import { pendingAskKeys } from "../lib/ask-user-bridge";
import { decodeCol } from "../../shared/message-blob";
import { createStaleCache } from "../lib/stale-cache";
import { createProviderRegistry, matchServer, writeProviderToken, type ProviderRegistry } from "../services/machine-providers";

/** Global IPv4 addresses bound to this machine's interfaces: what a provider lists as the server's address. */
function localPublicAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal || a.family !== "IPv4") continue;
      const [p, q] = a.address.split(".").map(Number);
      const isPrivate = p === 10 || p === 127 || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 169 && q === 254) || (p === 100 && q >= 64 && q <= 127);
      if (!isPrivate) out.push(a.address);
    }
  }
  return out;
}

const REMOTE_TIMEOUT_MS = 5_000;
const SAMPLE_GAP_MS = 30_000;
const MAX_SAMPLES = 720;
/** A node's answer is reused this long so several windows polling do not become several calls to the node. */
const REMOTE_TTL_MS = 10_000;

type Identity = { hostname: string; ips: string[] };
type Remote = { metrics: MachineMetrics | null; reason: string | null; identity?: Identity };

export function createMachinesOverviewRoute(ctx: AppContext, opts: { registry?: ProviderRegistry; fetchImpl?: typeof fetch; now?: () => number } = {}): RouteHandler {
  const { json, readJSON, matchRoute, errorResponse, machineStore } = ctx;
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const registry = opts.registry ?? createProviderRegistry({ stateDir: ctx.STATE_DIR, fetchImpl });
  const history = new Map<string, MachineSample[]>();
  const baseUrls = new Map<string, string>();
  // Each node is its own key: a slow or powered-off node keeps its last answer (with its age) and never delays the others.
  const remotes = createStaleCache<string, Remote>({
    ttlMs: REMOTE_TTL_MS,
    timeoutMs: REMOTE_TIMEOUT_MS + 500,
    // A node never read yet is waited for (its own fetch timeout, as before): a first answer must not paint a live node red.
    firstWaitMs: REMOTE_TIMEOUT_MS,
    now,
    load: (id) => fetchRemote(id, baseUrls.get(id) ?? ""),
  });

  async function fetchRemote(id: string, baseUrl: string): Promise<Remote> {
    const token = readNodeToken(ctx.STATE_DIR, id);
    if (!token) return { metrics: null, reason: "not_paired" };
    try {
      const res = await fetchImpl(`${baseUrl}/api/system/machine-metrics`, {
        headers: { Accept: "application/json", Cookie: `${NODE_SESSION_COOKIE}=${token}` },
        signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      });
      if (!res.ok) return { metrics: null, reason: `http_${res.status}` };
      const body = (await res.json()) as { metrics?: MachineMetrics; hostname?: unknown; publicIps?: unknown };
      const identity: Identity = {
        hostname: typeof body.hostname === "string" ? body.hostname : "",
        ips: Array.isArray(body.publicIps) ? body.publicIps.filter((x): x is string => typeof x === "string") : [],
      };
      return body.metrics ? { metrics: body.metrics, reason: null, identity } : { metrics: null, reason: "empty" };
    } catch {
      return { metrics: null, reason: "unreachable" };
    }
  }

  async function readRemote(id: string, baseUrl: string): Promise<Remote & { stale: boolean; ageMs: number | null }> {
    if (baseUrls.get(id) !== baseUrl) { baseUrls.set(id, baseUrl); remotes.delete(id); }
    // The load never throws (fetchRemote turns every failure into a reason); a load past the cache timeout still reads as unreachable.
    const r = await remotes.get(id).catch(() => ({ value: { metrics: null, reason: "unreachable" } as Remote, stale: false, ageMs: null }));
    return { ...r.value, stale: r.stale, ageMs: r.ageMs };
  }

  function record(id: string, m: MachineMetrics | null): MachineSample[] {
    const list = history.get(id) ?? [];
    const t = now();
    if (m && (list.length === 0 || t - list[list.length - 1].t >= SAMPLE_GAP_MS)) {
      list.push({ t, cpu: m.cpuPct, mem: m.memPct, disk: m.diskPct });
      if (list.length > MAX_SAMPLES) list.shift();
      history.set(id, list);
    }
    return list;
  }

  /** Scanning two days of messages for open questions is not free: tray windows share one scan. */
  let parkedCache: { at: number; keys: string[] } | null = null;
  async function parkedChats(): Promise<string[]> {
    if (parkedCache && now() - parkedCache.at < REMOTE_TTL_MS) return parkedCache.keys;
    let keys: string[] = [];
    try { keys = await chatsParkedOnQuestionAsync(ctx.db, decodeCol, { now: now(), ttlMs: PARKED_ASK_HOLD_MS, fastPathKeys: pendingAskKeys() }); } catch { /* no reading, no waiting chats */ }
    parkedCache = { at: now(), keys };
    return keys;
  }

  async function agentsByMachine(localId: string | null, machines: Array<{ id: string; baseUrl?: string | null }>) {
    try {
      // Read first: the open turns below are the ones of the moment the agents are read.
      const parked = await parkedChats();
      const openChats = new Map<string, number | null>();
      for (const s of ctx.turnLedger?.snapshot().open ?? []) {
        const startedAt = Date.parse(ctx.activeStreams.get(s.sessionKey)?.startedAt ?? "");
        openChats.set(s.sessionKey, Number.isFinite(startedAt) ? startedAt : null);
      }
      return readMachineAgents({
        db: ctx.db, machines: machines.map((m) => ({ id: m.id, baseUrl: m.baseUrl || null })),
        localId, openChats, parkedChats: parked, now: now(),
      });
    } catch {
      // The agents are an extra on the row: a failed read must not take the gauges down with it.
      return new Map<string, import("../../shared/machine-overview").MachineAgents>();
    }
  }

  async function overview(): Promise<MachineOverview> {
    const local = (() => { try { return machineStore.upsertLocal(); } catch { return null; } })();
    const { servers, errors } = await registry.servers();
    const machinesNow = machineStore.list();
    const agents = await agentsByMachine(local?.id ?? null, machinesNow);
    const rows = await Promise.all(machinesNow.map(async (m): Promise<MachineOverviewRow> => {
      const isLocal = m.id === local?.id;
      let metrics: MachineMetrics | null = null;
      let reason: string | null = null;
      let identity: Identity | undefined;
      let freshness: { stale: boolean; ageMs: number | null } | null = null;
      if (isLocal) metrics = readLocalMetrics(now(), nodeWorktreeDiskRoots(ctx));
      else if (!m.baseUrl || isCloudBaseUrl(m.baseUrl)) reason = "not_a_node";
      else {
        const r = await readRemote(m.id, m.baseUrl);
        ({ metrics, reason, identity } = r);
        freshness = { stale: r.stale, ageMs: r.ageMs };
      }

      const server = isLocal ? null : matchServer(servers, { ...m, reportedHostname: identity?.hostname, reportedIps: identity?.ips });
      // The provider's own word wins over a silent node: a machine it says is powered off is stopped, not broken.
      const stopped = server?.status === "off";
      const adapterId = server?.adapterId ?? null;
      return {
        id: m.id,
        name: m.name,
        local: isLocal,
        platform: m.platform || (isLocal ? process.platform : ""),
        state: metrics ? "live" : stopped ? "stopped" : "unreachable",
        reason: metrics ? null : stopped ? "powered_off" : reason,
        metrics,
        history: record(m.id, metrics),
        provider: server?.facts ?? null,
        ...(agents.get(m.id) ? { agents: agents.get(m.id) } : {}),
        providerError: !server && Object.keys(errors).length > 0 && !isLocal ? Object.values(errors)[0] : adapterId && errors[adapterId] ? errors[adapterId] : null,
        ...(identity?.hostname ? { reportedHostname: identity.hostname } : {}),
        ...(freshness?.stale ? { stale: true, ageMs: freshness.ageMs } : {}),
        at: now(),
      };
    }));
    return {
      machines: rows,
      providers: registry.adapters().map((a) => ({ id: a.id, label: a.label, configured: registry.configured(a.id) })),
    };
  }

  return async function machinesOverviewRouter(req, _url, pathname, method) {
    if (method === "GET" && pathname === "/api/machines/overview") return json(await overview());
    if (method === "GET" && pathname === "/api/system/machine-metrics") {
      return json({ metrics: readLocalMetrics(now(), nodeWorktreeDiskRoots(ctx)), hostname: os.hostname(), publicIps: localPublicAddresses() });
    }
    const tokenRoute = matchRoute(pathname, "/api/machines/providers/:id/token");
    if (tokenRoute && method === "PUT") {
      if (!registry.adapters().some((a) => a.id === tokenRoute.id)) return errorResponse(404, "unknown provider");
      const body = await readJSON(req);
      if (!body || (body.token !== null && typeof body.token !== "string")) return errorResponse(400, "token must be a string or null");
      if (!writeProviderToken(ctx.STATE_DIR, tokenRoute.id, body.token as string | null)) return errorResponse(400, "that does not look like an API token");
      return json({ ok: true, configured: registry.configured(tokenRoute.id) });
    }
    return null;
  };
}
