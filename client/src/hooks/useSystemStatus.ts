import { useState, useEffect, useCallback } from 'react';
import { BOOT_READ_TTL_MS, coalescedFetch } from '../lib/coalesceFetch';
import { isDocumentVisible, startVisibleInterval } from '../state/documentVisibility';
import type { PtyBridgeReason } from '../../../shared/pty-bridge';
import { tNow } from './useT';

export type GatewayStatus = "online" | "offline" | "timeout" | "connection_refused" | "server_error" | "auth_error";

/**
 * One live session inside the fleet, and WHICH PROJECT it belongs to.
 *
 * Mirror of `FleetSessionUsage` in `scripts/lib/usage/fleet-usage.ts`. The three
 * attribution fields are OPTIONAL: they arrive from the session registry, which
 * knows them for a terminal or a chat with a topic and not for a bare pid.
 *
 * Absent is NOT zero and NOT "no project": it means the server could not
 * resolve one for this row. Group by `projectIdForPath(projectPath)` (from
 * `shared/board.ts`) to line these rows up with `/api/usage/projects`, which is
 * keyed by that same id.
 */
export interface FleetSessionRow {
  sessionId: string;
  name: string;
  pid: number;
  processCount: number;
  memoryMB: number;
  /** `null` = not measured yet (no CPU delta), which is not "idle". */
  cpuPercent: number | null;
  /** Full topic uuid, when this session belongs to one. */
  topicId?: string;
  /** Working directory of the session's root process. */
  cwd?: string;
  /** Absolute project path. Absent = unresolved, not "outside any project". */
  projectPath?: string;
  /**
   * How strong the attribution is. `topic` = the session's topic declares this
   * project. `cwd` = nothing declared one and the working directory stands in,
   * which is right for a terminal opened inside a repo and wrong for a shell in
   * `$HOME`: filter those against the projects you actually know before rolling
   * them up, or the home directory becomes a project.
   */
  projectSource?: 'topic' | 'cwd';
}

export interface SystemStatus {
  timestamp: string;
  nativeGit?: {
    loaded: boolean;
    enabled: boolean;
    calls: number;
    fallbacks: number;
    lastError: string | null;
  };
  nativeFileTree?: {
    loaded: boolean;
    enabled: boolean;
    calls: number;
    fallbacks: number;
    lastError: string | null;
  };
  processSpawns?: {
    windowMinutes: number;
    sampledAt: string;
    counts: {
      gitStatus: Record<string, number>;
      gitFetch: Record<string, number>;
      lsof: Record<string, number>;
      vmStat: Record<string, number>;
      other: Record<string, number>;
    };
  };
  /** The whole Mac in percent (0-100), `null` = not measured. Absent on an
   *  older server. The one number the status dot says is the larger. */
  machine?: { machineCpuPct: number | null; machineMemPct: number | null };
  gateway: {
    online: boolean;
    status: GatewayStatus;
    latencyMs: number;
    httpStatus?: number;
    lastCheckedAt: string | null;
  };
  server: {
    uptimeMs: number;
    startedAt: string;
    memoryMB: number;
    heapUsedMB: number;
    heapTotalMB: number;
    /** Dev bundle hot-delivery active (topics-dev.json present): windows
     *  self-reload on each rebuild. Drives the quiet "auto-update" badge. */
    devReload?: boolean;
    ptyBridge?: {
      implementation: 'rust' | 'node' | 'unknown';
      reason: PtyBridgeReason;
      path: string | null;
      /** The process holding the bridge socket, and since when (ISO). */
      pid?: number | null;
      startedAt?: string | null;
      connected: boolean;
    };
    /** Who answers on the public port, and why. */
    rustFront?: 'off' | 'serving' | 'notBuilt' | 'notStarted' | 'gaveUp';
    /**
     * I modelli visti girare e NON presenti nella tabella prezzi del server.
     *
     * I loro turni vengono contati a costo ZERO, che e' indistinguibile da «non
     * e' costato niente»: e' la stessa forma di guasto che ha tenuto ogni Opus
     * tariffato al triplo per mesi senza che niente lo dicesse. Un modello nuovo
     * non e' un errore — ma deve VEDERSI, o il totale della spesa mente in
     * silenzio. Vuoto/assente = tutto tariffato.
     */
    unpricedModels?: string[];
    /**
     * The WHOLE server side: this process plus the detached sidecars (pty-bridge,
     * ai-bridge, WebRTC) and every process under them — the `claude` CLIs, MCP
     * servers and headless Chromes that hold most of Topics' RAM. `memoryMB`
     * above is the Bun process alone and is ~50x smaller.
     *
     * Summed from `ps rss`, NOT the phys_footprint the desktop shell reports:
     * the two are different metrics and are shown as separate lines, never
     * silently added into one. Absent where `ps` isn't usable (Windows).
     */
    fleet?: {
      processCount: number;
      memoryMB: number;
      /** Sum of `ps %cpu`; > 100 is normal on a multi-core box. */
      /** Scala 0-100 dell'INTERA macchina (già diviso per i core lato server),
       *  non la somma per-core di `ps`. Confrontabile con la CPU di sistema. */
      cpuPercent: number;
      /** Core logici su cui `cpuPercent` è normalizzato. */
      cpuCores: number;
      /** Da dove viene `memoryMB`: `footprint` è la metrica buona (la stessa
       *  della shell e di Monitoraggio Attività); `rss` è il ripiego e
       *  sovrastima le pagine condivise; `mixed` = copertura parziale. */
      memMetric: 'footprint' | 'rss' | 'mixed';
      roots: { kind: string; pid: number; processCount: number; memoryMB: number; cpuPercent: number }[];
      /** Ripartizione per SESSIONE dentro il pty-bridge: `roots` dice quanto
       *  tiene il bridge in tutto, questo quanto ne tiene ciascuna sessione.
       *  `cpuPercent: null` = non ancora misurata, che non è zero. */
      sessions: FleetSessionRow[];
      /** Memory of the script processes (the agents' work): outside `memoryMB`,
       *  the UI adds it to the total and also shows it alone. */
      scriptsMB: number;
      scriptsProcessCount: number;
      scriptsCpuPercent: number;
      supported: boolean;
    };
  };
  cpu?: {
    cores: number;
    loadAvg1: number;
    loadAvg5: number;
    loadAvg15: number;
    /** load1 / cores * 100, or null on platforms without loadavg (Windows). */
    loadPercent: number | null;
  };
  connections: {
    wsClients: number;
    /** Distinct contextIds in the /ws/browser registry (one per open pane). */
    browserWsContexts: number;
    /** Total sockets across those contexts (a shared pane has more than one). */
    browserWsSockets: number;
    activeStreams: number;
    streamKeys: string[];
  };
  topics: {
    activeCount: number;
    totalCount: number;
  };
  cronJobs: {
    enabled: number;
    disabled: number;
    total: number;
    nextRun?: string;
  };
  sessions: {
    total: number;
    byType: Record<string, number>;
  };
}

export function useSystemStatus(enabled = true, intervalMs = 30000) {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      // Several surfaces mount this hook at boot (the load dot, the system
      // menu): one GET for all of them, and a low one — the `ps` scan behind
      // it is not what the first paint waits for.
      const res = await coalescedFetch('/api/system/status', { priority: 'low' }, { ttlMs: BOOT_READ_TTL_MS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setStatus(data);
      setError(null);
    } catch {
      setError(tNow('system.statusFailed'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;

    const poll = async () => {
      if (!active || !isDocumentVisible()) return;
      await fetchStatus();
    };

    poll();
    const stopPolling = startVisibleInterval(poll, intervalMs);

    return () => {
      active = false;
      stopPolling();
    };
  }, [enabled, intervalMs, fetchStatus]);

  return { status, loading, error, refresh: fetchStatus };
}
