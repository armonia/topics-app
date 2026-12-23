/**
 * MachineStore — Phase D · machines table CRUD + local heartbeat upsert.
 *
 * The local machine is identified by hostname (UNIQUE in the schema).
 * upsertLocal() is idempotent: it creates a new row on first run, then
 * just refreshes `last_heartbeat_at` / `last_seen_at` / `status` on
 * subsequent calls.
 */
import { cpuGateClosed } from "./dispatch-overflow";
import type { Database } from "bun:sqlite";
import { hostname, arch, platform } from "node:os";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// La riga `machines` è servita al client tale e quale: la dichiarazione sta in
// `shared/types.ts` così non ce n'è una seconda copia in client/src/types.
export type { Machine } from "../../shared/types";
import type { Machine } from "../../shared/types";
import type { MachineWorktreeReport } from "../../shared/worktree-summary";
import type { MachineCapabilities } from "./machine-capabilities";

export class MachineInUseError extends Error {
  constructor(
    public readonly topicCount: number,
    public readonly taskCount: number = 0,
  ) {
    super(
      `Machine has ${topicCount} topic(s) and ${taskCount} task(s). Clear or reassign them first.`,
    );
    this.name = "MachineInUseError";
  }
}

export interface MachineStore {
  /** Insert-or-refresh the local machine row. Returns the canonical row. */
  upsertLocal(): Machine;
  /**
   * The local machine row, read-only: never inserts or updates. `null` only before the first
   * `upsertLocal()` this process has ever run (the row does not exist yet). Safe to call under
   * the primary-switch fence (`query_only` ON), unlike `upsertLocal()`.
   */
  getLocal(): Machine | null;
  /** Mark every other machine whose heartbeat is older than `staleMs` as offline. Returns the rows that flipped. */
  markStaleOffline(staleMs: number): Machine[];
  get(id: string): Machine | null;
  getByHostname(host: string): Machine | null;
  list(): Machine[];
  rename(id: string, name: string): Machine | null;
  /** Declare how many cards the node runs at once (`null` = default). */
  setSlots(id: string, slots: number | null): Machine | null;
  /** The orphaned-offload-round cleanup declared for a machine (`root` null = off). */
  getOffloadCleanup(id: string): { root: string | null; afterMin: number | null };
  /** Declare it: where the job folders live and the idle minutes after which one is an orphan. Both null = off. */
  setOffloadCleanup(id: string, root: string | null, afterMin: number | null): Machine | null;
  /** The just-in-time runner broker settings of a machine (raw JSON, null = off). */
  getOffloadConfig(id: string): string | null;
  setOffloadConfig(id: string, json: string | null): Machine | null;
  /**
   * Insert-or-refresh a PAIRED node row, keyed by hostname like the local one.
   * `baseUrl` is where it answers; the device token never comes through here.
   */
  upsertNode(input: { hostname: string; name: string; baseUrl: string; reportedHostname?: string | null }): Machine;
  /**
   * A node paired through a tunnel is stored under its URL host (`127.0.0.1:3401`). Once it says its
   * real name, the row takes it, so a primary switch finds it by that name. Refused (`null`) when the
   * name is empty, the row is gone, or another row already holds it.
   */
  setNodeHostname(id: string, host: string): Machine | null;
  /**
   * Heartbeat only: mark the row online and stamp the time, touching nothing else. A probe that
   * wrote the whole row back from an older read could undo a rename or a re-pairing done meanwhile.
   * `null` when the row is gone.
   */
  touchNode(id: string): Machine | null;
  /**
   * What a node said about itself on the last probe: its real version (written to the row) and the
   * coding models it can run (kept in memory, re-read every probe). `null` when the row is gone.
   */
  recordReported(id: string, input: { version?: string | null; models?: string[] | null; runtimes?: string[] | null; freeMemoryMb?: number | null; freeDiskGb?: number | null; cpuBusyPercent?: number | null; resourceReport?: boolean; capabilities?: MachineCapabilities | null }): Machine | null;
  /**
   * Say a node is offline NOW, whatever its last heartbeat: the cloud row has
   * no heartbeat of its own, and an account without an active cloud environment
   * must not read as a machine the overflow can send cards to. `null` = no
   * flip (gone, or already offline).
   */
  markNodeOffline(id: string): Machine | null;
  /**
   * The read-model of a machine's worktrees (`machines.worktree_summary`, T12): what its node
   * reported on the last probe. Written only when it changed; a schema without the column is a no-op.
   */
  recordWorktreeReport(id: string, report: MachineWorktreeReport): void;
  /** The last worktree report of a machine; `null` = never reported. */
  worktreeReport(id: string): MachineWorktreeReport | null;
  /** How many tasks still name this machine. Feeds the MACHINE-01 conflict. */
  countTasks(id: string): number;
  delete(id: string): boolean;
}

function readDaemonVersion(baseDir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(baseDir, "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function createMachineStore(db: Database, baseDir: string): MachineStore {
  const stmts = {
    insert: db.prepare(`
      INSERT INTO machines
        (id, name, hostname, arch, platform, daemon_version, status,
         last_heartbeat_at, last_seen_at, acknowledged_warnings,
         created_at, updated_at)
      VALUES
        ($id, $name, $hostname, $arch, $platform, $daemon_version, 'online',
         $now, $now, NULL,
         $now, $now)
    `),
    getById: db.prepare(`SELECT * FROM machines WHERE id = ?`),
    getByHostname: db.prepare(`SELECT * FROM machines WHERE hostname = ?`),
    getByBaseUrl: db.prepare(`SELECT * FROM machines WHERE base_url = ? ORDER BY created_at LIMIT 1`),
    list: db.prepare(`SELECT * FROM machines ORDER BY last_heartbeat_at DESC`),
    refresh: db.prepare(`
      UPDATE machines SET
        daemon_version = $daemon_version,
        status = 'online',
        last_heartbeat_at = $now,
        last_seen_at = $now,
        updated_at = $now
      WHERE id = $id
    `),
    markOffline: db.prepare(`
      UPDATE machines SET status = 'offline', updated_at = $now
      WHERE last_heartbeat_at < $threshold AND status = 'online' AND id != $localId
    `),
    listSinceFlip: db.prepare(`
      SELECT * FROM machines WHERE updated_at = $now AND status = 'offline' AND id != $localId
    `),
    rename: db.prepare(`UPDATE machines SET name = ?, updated_at = ? WHERE id = ?`),
    setHostname: db.prepare(`UPDATE machines SET hostname = ?, updated_at = ? WHERE id = ? AND hostname = ?`),
    setSlots: db.prepare(`UPDATE machines SET slots = ?, updated_at = ? WHERE id = ?`),
    getOffload: db.prepare(`SELECT offload_root, offload_orphan_after_min FROM machines WHERE id = ?`),
    getOffloadConfig: db.prepare(`SELECT offload_config FROM machines WHERE id = ?`),
    setOffloadConfig: db.prepare(`UPDATE machines SET offload_config = ?, updated_at = ? WHERE id = ?`),
    setOffload: db.prepare(`UPDATE machines SET offload_root = ?, offload_orphan_after_min = ?, updated_at = ? WHERE id = ?`),
    insertNode: db.prepare(`
      INSERT INTO machines
        (id, name, hostname, arch, platform, daemon_version, status,
         last_heartbeat_at, last_seen_at, acknowledged_warnings, base_url,
         created_at, updated_at)
      VALUES
        ($id, $name, $hostname, '', '', '0.0.0', 'online',
         $now, $now, NULL, $base_url,
         $now, $now)
    `),
    refreshNode: db.prepare(`
      UPDATE machines SET
        name = $name, base_url = $base_url, status = 'online',
        last_heartbeat_at = $now, last_seen_at = $now, updated_at = $now
      WHERE id = $id
    `),
    touchNode: db.prepare(`
      UPDATE machines SET status = 'online', last_heartbeat_at = $now, last_seen_at = $now, updated_at = $now
      WHERE id = $id
    `),
    setVersion: db.prepare(`UPDATE machines SET daemon_version = ? WHERE id = ?`),
    markNodeOffline: db.prepare(`
      UPDATE machines SET status = 'offline', updated_at = $now WHERE id = $id AND status != 'offline'
    `),
    countTopics: db.prepare(`SELECT COUNT(*) as n FROM topics WHERE machine_id = ?`),
    countTasks: db.prepare(`SELECT COUNT(*) as n FROM tasks WHERE machine_id = ?`),
    delete: db.prepare(`DELETE FROM machines WHERE id = ?`),
  };

  // Models a node reported: volatile on purpose, the next probe (30 s) refills it.
  const reportedModels = new Map<string, string[]>();
  // Coding runtimes a node reported ready (`codex`, `jcode`...): volatile like the models.
  const reportedRuntimes = new Map<string, string[]>();
  /** What each node said it can do on its last probe (MACHINE-20); a failed read keeps the last answer. */
  const reportedCapabilities = new Map<string, MachineCapabilities>();
  // Free RAM a node reported: volatile too. A probe that gets no figure clears it, so a stale
  // number never keeps a node's seats cut after it stopped reporting.
  // Free disk a node reported (GB): volatile like the RAM figure, cleared by a probe that gets none.
  const reportedFreeDisk = new Map<string, { gb: number; at: number }>();
  const freshFreeDisk = (id: string): number | undefined => {
    const r = reportedFreeDisk.get(id);
    if (!r) return undefined;
    if (Date.now() - r.at > 3 * 60_000) { reportedFreeDisk.delete(id); return undefined; }
    return r.gb;
  };
  const reportedFreeMemory = new Map<string, { value: number; at: number }>();
  /** CPU busy % each node last reported, with the same freshness rule as the RAM (MACHINE-35). */
  const reportedCpu = new Map<string, { value: number; at: number }>();
  /** The CPU gate of each node after hysteresis: closes at 60%, reopens under 50% (`cpuGateClosed`). */
  const cpuClosedById = new Map<string, boolean>();
  /** Nodes whose daemon declared `resourceReport: 1` on its last probe (MACHINE-35). */
  const declaresReport = new Set<string>();
  /** When the older of a node's fresh RAM and CPU readings arrived; absent when either is missing. */
  const resourcesAt = (id: string): number | undefined => {
    const mem = freshFreeMemory(id) !== undefined ? reportedFreeMemory.get(id)?.at : undefined;
    const cpu = freshCpu(id) !== undefined ? reportedCpu.get(id)?.at : undefined;
    return mem !== undefined && cpu !== undefined ? Math.min(mem, cpu) : undefined;
  };
  /** A RAM reading older than this is dropped: declared slots apply again. */
  const FREE_MEMORY_TTL_MS = 3 * 60_000;
  /** A node reading still fresh, or undefined (and forgotten) once older than the TTL. */
  const freshReading = (readings: Map<string, { value: number; at: number }>, id: string): number | undefined => {
    const r = readings.get(id);
    if (!r) return undefined;
    if (Date.now() - r.at > FREE_MEMORY_TTL_MS) { readings.delete(id); return undefined; }
    return r.value;
  };
  const freshFreeMemory = (id: string) => freshReading(reportedFreeMemory, id);
  const freshCpu = (id: string) => freshReading(reportedCpu, id);

  // Prepared on first use: a database older than the column answers null instead of failing the store.
  let reportStatements: { get: ReturnType<Database["prepare"]>; set: ReturnType<Database["prepare"]> } | null = null;
  const reports = () => (reportStatements ??= {
    get: db.prepare(`SELECT worktree_summary FROM machines WHERE id = ?`),
    set: db.prepare(`UPDATE machines SET worktree_summary = ? WHERE id = ?`),
  });

  function worktreeReport(id: string): MachineWorktreeReport | null {
    try {
      const raw = (reports().get.get(id) as { worktree_summary: string | null } | null)?.worktree_summary;
      if (!raw) return null;
      const parsed = JSON.parse(raw) as MachineWorktreeReport;
      return typeof parsed?.supported === "boolean" ? { supported: parsed.supported, summary: parsed.summary ?? null } : null;
    } catch {
      return null;
    }
  }

  function rowToMachine(row: any): Machine {
    let warnings: Record<string, string> = {};
    if (row.acknowledged_warnings) {
      try { warnings = JSON.parse(row.acknowledged_warnings); } catch { /* corrupt warnings JSON: keep the empty default */ }
    }
    return {
      id: row.id,
      name: row.name,
      hostname: row.hostname,
      arch: row.arch,
      platform: row.platform,
      daemonVersion: row.daemon_version,
      status: row.status,
      lastHeartbeatAt: row.last_heartbeat_at,
      lastSeenAt: row.last_seen_at,
      acknowledgedWarnings: warnings,
      baseUrl: row.base_url ?? null,
      slots: row.slots ?? null,
      ...(reportedModels.has(row.id) ? { models: reportedModels.get(row.id)! } : {}),
      ...(reportedRuntimes.has(row.id) ? { runtimes: reportedRuntimes.get(row.id)! } : {}),
      ...(reportedCapabilities.has(row.id) ? { capabilities: reportedCapabilities.get(row.id)! } : {}),
      ...(freshFreeMemory(row.id) !== undefined ? { freeMemoryMb: freshFreeMemory(row.id)! } : {}),
      ...(freshFreeDisk(row.id) !== undefined ? { freeDiskGb: freshFreeDisk(row.id)! } : {}),
      ...(freshCpu(row.id) !== undefined ? { cpuBusyPercent: freshCpu(row.id)!, cpuClosed: cpuClosedById.get(row.id) ?? true } : {}),
      ...(resourcesAt(row.id) !== undefined ? { resourcesAtMs: resourcesAt(row.id)! } : {}),
      ...(declaresReport.has(row.id) ? { resourceReport: true } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function upsertLocal(): Machine {
    const host = hostname();
    const now = new Date().toISOString();
    const existing = stmts.getByHostname.get(host) as any;
    if (existing) {
      stmts.refresh.run({
        $id: existing.id,
        $daemon_version: readDaemonVersion(baseDir),
        $now: now,
      });
      const refreshed = stmts.getById.get(existing.id);
      if (!refreshed) throw new Error("upsertLocal: refreshed row vanished");
      return rowToMachine(refreshed);
    }
    const id = randomUUID();
    stmts.insert.run({
      $id: id,
      $name: host,
      $hostname: host,
      $arch: arch(),
      $platform: platform(),
      $daemon_version: readDaemonVersion(baseDir),
      $now: now,
    });
    const row = stmts.getById.get(id);
    if (!row) throw new Error("upsertLocal: insert succeeded but row missing");
    return rowToMachine(row);
  }

  function markStaleOffline(staleMs: number): Machine[] {
    const now = new Date().toISOString();
    const threshold = new Date(Date.now() - staleMs).toISOString();
    const local = stmts.getByHostname.get(hostname()) as any;
    const localId = local?.id ?? "";
    stmts.markOffline.run({ $now: now, $threshold: threshold, $localId: localId });
    const rows = stmts.listSinceFlip.all({ $now: now, $localId: localId }) as any[];
    return rows.map(rowToMachine);
  }

  return {
    upsertLocal,
    getLocal() {
      const row = stmts.getByHostname.get(hostname());
      return row ? rowToMachine(row) : null;
    },
    markStaleOffline,
    get(id) {
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    getByHostname(host) {
      const row = stmts.getByHostname.get(host);
      return row ? rowToMachine(row) : null;
    },
    list() {
      return (stmts.list.all() as any[]).map(rowToMachine);
    },
    upsertNode({ hostname: host, name, baseUrl, reportedHostname }) {
      const now = new Date().toISOString();
      // A row renamed by `setNodeHostname` is no longer under the URL host: found again by its address.
      // A machine this server knew before it had an address (base_url NULL) is found by the hostname the
      // node reports, so pairing through a tunnel reuses it instead of inserting a second row. Never the
      // local row, and never one already paired (that one is another machine with the same name).
      const reported = reportedHostname ? stmts.getByHostname.get(reportedHostname) as
        { id: string; base_url: string | null; hostname: string } | null : null;
      const reusable = reported && reported.base_url == null && reported.hostname !== hostname() ? reported : null;
      const existing = (stmts.getByHostname.get(host) ?? stmts.getByBaseUrl.get(baseUrl) ?? reusable) as { id: string } | null;
      const id = existing?.id ?? randomUUID();
      if (existing) {
        stmts.refreshNode.run({ $id: id, $name: name, $base_url: baseUrl, $now: now });
      } else {
        stmts.insertNode.run({
          $id: id, $name: name, $hostname: host, $base_url: baseUrl, $now: now,
        });
      }
      const row = stmts.getById.get(id);
      if (!row) throw new Error("upsertNode: row missing after write");
      return rowToMachine(row);
    },
    setNodeHostname(id, host) {
      if (!host || stmts.getByHostname.get(host)) return null;
      const current = stmts.getById.get(id) as { hostname: string } | null;
      if (!current) return null;
      const res = stmts.setHostname.run(host, new Date().toISOString(), id, current.hostname);
      if (res.changes === 0) return null;
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    touchNode(id) {
      stmts.touchNode.run({ $id: id, $now: new Date().toISOString() });
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    recordReported(id, input) {
      if (input.version) stmts.setVersion.run(input.version, id);
      if (input.models) reportedModels.set(id, [...input.models]);
      if (input.runtimes) reportedRuntimes.set(id, [...input.runtimes]);
      if (input.capabilities) reportedCapabilities.set(id, input.capabilities);
      if (input.freeMemoryMb != null) reportedFreeMemory.set(id, { value: input.freeMemoryMb, at: Date.now() });
      else if (input.freeMemoryMb === null) reportedFreeMemory.delete(id);
      if (input.resourceReport === true) declaresReport.add(id);
      else if (input.resourceReport === false) declaresReport.delete(id);
      if (input.cpuBusyPercent != null) {
        reportedCpu.set(id, { value: input.cpuBusyPercent, at: Date.now() });
        cpuClosedById.set(id, cpuGateClosed(input.cpuBusyPercent, cpuClosedById.get(id) ?? true));
      } else if (input.cpuBusyPercent === null) { reportedCpu.delete(id); cpuClosedById.delete(id); }
      if (input.freeDiskGb != null) reportedFreeDisk.set(id, { gb: input.freeDiskGb, at: Date.now() });
      else if (input.freeDiskGb === null) reportedFreeDisk.delete(id);
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    markNodeOffline(id) {
      const res = stmts.markNodeOffline.run({ $id: id, $now: new Date().toISOString() });
      if (res.changes === 0) return null;
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    recordWorktreeReport(id, report) {
      try {
        const next = JSON.stringify({ supported: report.supported, summary: report.summary });
        const prev = (reports().get.get(id) as { worktree_summary: string | null } | null)?.worktree_summary ?? null;
        if (prev !== next) reports().set.run(next, id);
      } catch { /* schema older than the column: nothing to keep it in */ }
    },
    worktreeReport,
    countTasks(id) {
      return (stmts.countTasks.get(id) as { n: number } | null)?.n ?? 0;
    },
    rename(id, name) {
      stmts.rename.run(name, new Date().toISOString(), id);
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    setSlots(id, slots) {
      stmts.setSlots.run(slots, new Date().toISOString(), id);
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    getOffloadCleanup(id) {
      const row = stmts.getOffload.get(id) as { offload_root: string | null; offload_orphan_after_min: number | null } | null;
      return { root: row?.offload_root ?? null, afterMin: row?.offload_orphan_after_min ?? null };
    },
    setOffloadCleanup(id, root, afterMin) {
      stmts.setOffload.run(root, afterMin, new Date().toISOString(), id);
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    getOffloadConfig(id) {
      return (stmts.getOffloadConfig.get(id) as { offload_config: string | null } | null)?.offload_config ?? null;
    },
    setOffloadConfig(id, json) {
      stmts.setOffloadConfig.run(json, new Date().toISOString(), id);
      const row = stmts.getById.get(id);
      return row ? rowToMachine(row) : null;
    },
    delete(id) {
      const topics = (stmts.countTopics.get(id) as { n: number } | null)?.n ?? 0;
      const tasks = (stmts.countTasks.get(id) as { n: number } | null)?.n ?? 0;
      if (topics > 0 || tasks > 0) throw new MachineInUseError(topics, tasks);
      const result = stmts.delete.run(id);
      return result.changes > 0;
    },
  };
}
