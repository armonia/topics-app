/**
 * What the live weight sampler costs on THIS machine's real process table.
 *
 * `bun run scripts/card-live-weight-bench.ts [iterations]` takes one real `ps`
 * (the dispatcher beat already pays for it, so it is outside the timing), then
 * times what the sampler adds per beat: the per-session attribution of the
 * table, one disk counter per attributed process, and the ledger's
 * bookkeeping. It prints the CPU per reading and its share of one core and of
 * the machine at the dispatcher's 10 s beat. Read-only: it signals nothing.
 */
import { cpus } from "node:os";
import { snapshot, procFootprintKB } from "../server/lib/fleet-usage";
import { attributeProcesses, type AttrHead, type AttrRow } from "../server/lib/session-attribution";
import { createCardLiveWeights, procDiskBytes } from "../server/lib/card-live-weight";

const BEAT_MS = 10_000;
const iterations = Math.max(1, Number(process.argv[2] ?? 60) || 60);

const ps = await snapshot();
const rows: AttrRow[] = ps.map((r) => ({ pid: r.pid, ppid: r.ppid, memKB: r.footprintKB ?? r.rssKB, cpu: r.cpu, command: r.command }));
// Every agent CLI on the table is one session, the way the server registers them.
const heads: AttrHead[] = ps
  .filter((r) => /(^|\/)claude(\s|$)/.test(r.command) || /(^|\/)codex(\s|$)/.test(r.command))
  .map((r) => ({ pid: r.pid, unit: `s:${r.pid}` }));
const units = heads.map((h) => h.unit);

const ledger = createCardLiveWeights();
const costs: number[] = [];
for (let i = 0; i < iterations; i++) {
  const before = process.cpuUsage();
  const attribution = attributeProcesses({ rows, roots: [], heads, units });
  const samples = units.map((u) => {
    const load = attribution.units.get(u);
    return { taskId: u, memMB: (load?.ownKB ?? 0) / 1024, cpuPct: null, pids: load?.ownPids ?? [] };
  });
  ledger.record(samples);
  const spent = process.cpuUsage(before);
  costs.push((spent.user + spent.system) / 1000);
}
// The first reading warms the JIT; the beat reads a warm process.
const warm = costs.length > 1 ? costs.slice(1) : costs;
const mean = warm.reduce((s, c) => s + c, 0) / warm.length;
const max = Math.max(...warm);
const cores = cpus().length || 1;
const coreShare = (mean / BEAT_MS) * 100;
const diskReadable = rows.filter((r) => procDiskBytes(r.pid) !== null).length;
console.log(JSON.stringify({
  processes: rows.length,
  sessions: heads.length,
  diskCountersReadable: `${diskReadable}/${rows.length}`,
  footprintReader: procFootprintKB(process.pid) !== null,
  iterations: warm.length,
  cpuMsPerSampleMean: Number(mean.toFixed(3)),
  cpuMsPerSampleMax: Number(max.toFixed(3)),
  oneCorePct: Number(coreShare.toFixed(4)),
  machinePct: Number((coreShare / cores).toFixed(5)),
  cores,
  sessionsMemMB: ledger.list().map((w) => Math.round(w.memMB)),
}, null, 2));
