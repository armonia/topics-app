/**
 * THE ONE READER OF THE LOAD SAMPLE. Mounted once per window by the surface
 * that is always there (the user card on the desktop, the profile door's dot
 * on the phone), it reads the server's and the shell's numbers and publishes
 * them (`state/systemLoad`, which says why two readers would be wrong): the
 * card's figures and the menu subscribe to what it publishes.
 */
import { useEffect, useMemo } from 'react';
// Relative imports: `TopicsLoadDot.test.tsx` mounts this under `bun test`,
// which does not resolve the `@/` alias.
import { useSystemStatus } from './useSystemStatus';
import { usePerfMetrics } from './usePerfMetrics';
import { useFps } from '../lib/fpsMonitor';
import { computeTopicsFootprint } from '../lib/topicsFootprint';
import { publishLoad, type SystemLoad } from '../state/systemLoad';
import { machineBusyPct, machineMemPct } from '../lib/machineBusy';

export function useLoadSampler(): SystemLoad {
  // System status is a server round trip, once a minute; the shell metrics are
  // a local call, every five seconds, since the number has to move while you
  // watch something run. Both hooks pause on a hidden window by themselves.
  const { status } = useSystemStatus(true, 60000);
  const perf = usePerfMetrics(true, 5000);
  const fps = useFps();

  const fleet = status?.server.fleet;
  const serverMB = fleet?.memoryMB ?? status?.server.memoryMB ?? null;
  const usage = computeTopicsFootprint({
    deviceMB: perf?.memory?.totalMB ?? null,
    deviceProcessCount: perf?.memory?.processCount ?? 0,
    devicePartial: perf?.partial ?? false,
    deviceCpu: perf?.cpu.total ?? null,
    serverMB,
    serverProcessCount: fleet?.processCount ?? (serverMB !== null ? 1 : 0),
    serverMetric: fleet?.memMetric ?? 'rss',
    serverCpu: fleet?.cpuPercent ?? null,
    scriptsMB: fleet?.scriptsMB ?? 0,
    scriptsProcessCount: fleet?.scriptsProcessCount ?? 0,
    scriptsCpu: fleet?.scriptsCpuPercent ?? 0,
    sampleKey: status?.timestamp,
  });

  // How busy the whole Mac is, the number every load surface says: the larger
  // of its CPU and memory shares (`lib/machineBusy`).
  const busyPct = machineBusyPct(status?.machine);
  const measured = busyPct != null;
  const level = measured ? busyPct / 100 : 0;
  const { totalMB, totalCpu } = usage;
  const partial = usage.memPartial || usage.cpuPartial;
  const machineCpuPct = status?.machine?.machineCpuPct ?? null;
  const memPct = machineMemPct(status?.machine);
  const load = useMemo((): SystemLoad => (
    { livello: level, misurato: measured, totalMB, totalCpu, fps, partial, machineCpuPct, machineMemPct: memPct }
  ), [level, measured, totalMB, totalCpu, fps, partial, machineCpuPct, memPct]);
  // In an effect and not during render: a render that writes to a store
  // outside React is the one shape that can tear a concurrent render.
  useEffect(() => { publishLoad(load); }, [load]);
  return load;
}
