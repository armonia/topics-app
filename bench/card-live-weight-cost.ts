/**
 * WHAT THE CARD METER COSTS, measured on this machine (`server/lib/card-live-weight.ts`).
 *
 * Starts N fake cards under this process (a `sh` per card, each with K
 * children, every card in its own folder), takes the real process table the
 * fleet probe takes (`ps -axo pid,ppid,rss,pcpu,time,command`), then samples the
 * meter on it with the real readers (`procCwd`, `procDiskIo`). Reports:
 *  - the meter's own time per sample and its share of one core at the host's
 *    10 s cadence (what the meter ADDS: the table is the fleet probe's);
 *  - the `ps` snapshot's time, for reference (already paid every 4 s window).
 *
 *   bun run bench/card-live-weight-cost.ts [cards=6] [children=4] [samples=30]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCardLiveWeightMeter } from "../server/lib/card-live-weight";
import { procCwd, snapshot } from "../server/lib/fleet-usage";
import { procDiskIo } from "../server/lib/proc-disk-io";
import { machineCores } from "../server/lib/machine-cores";

const [cards = 6, children = 4, samples = 30] = process.argv.slice(2).map(Number);
const CADENCE_MS = 10_000;
const dirs: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];
for (let i = 0; i < cards; i++) {
  const dir = mkdtempSync(join(tmpdir(), `card-${i}-`));
  dirs.push(dir);
  const script = Array.from({ length: children }, () => "sleep 600 &").join(" ") + " wait";
  procs.push(Bun.spawn(["sh", "-c", script], { cwd: dir, stdout: "ignore", stderr: "ignore" }));
}
await Bun.sleep(500);
const meter = createCardLiveWeightMeter({ cwdOf: procCwd, diskIo: procDiskIo, cores: machineCores });
const liveCards = dirs.map((cwd, i) => ({ taskId: `card-${i}`, cwd }));
const psMs: number[] = [];
const sampleMs: number[] = [];
let rowsCount = 0;
for (let s = 0; s < samples; s++) {
  const t0 = performance.now();
  const rows = await snapshot();
  psMs.push(performance.now() - t0);
  rowsCount = rows.length;
  const t1 = performance.now();
  meter.sample(rows, [process.pid], liveCards);
  sampleMs.push(performance.now() - t1);
  await Bun.sleep(50);
}
const r = meter.readings();
for (const p of procs) p.kill("SIGKILL");
for (const d of dirs) rmSync(d, { recursive: true, force: true });
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
const max = (v: number[]) => Math.max(...v);
const out = {
  platform: process.platform, cores: machineCores(), processTableRows: rowsCount, cards, childrenPerCard: children, samples,
  attributedProcessesPerCard: r.map((x) => x.processCount),
  meterMsMedian: +median(sampleMs).toFixed(3), meterMsMax: +max(sampleMs).toFixed(3),
  meterShareOfOneCoreAt10sPct: +((median(sampleMs) / CADENCE_MS) * 100).toFixed(4),
  psSnapshotMsMedian: +median(psMs).toFixed(2), psShareOfOneCoreAt4sPct: +((median(psMs) / 4000) * 100).toFixed(3),
};
console.log(JSON.stringify(out, null, 2));
