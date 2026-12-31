/**
 * WHAT THE PERFORMANCE PART OF THE SYSTEM PAGE MEASURES AND SWITCHES, apart from
 * how it is drawn.
 */
import '../../lib/i18n-perf-words';
import { useEffect, useMemo, useState } from 'react';
import { useFps, useFpsHistory } from '@/lib/fpsMonitor';
import { usePerfMetrics } from '@/hooks/usePerfMetrics';
import { useSystemStatus } from '@/hooks/useSystemStatus';
import { computeTopicsFootprint } from '@/lib/topicsFootprint';
import { scegliVerdetto } from './verdict';
import { useFeatureWeights } from '@/hooks/useFeatureWeights';
import { vociPerNatura } from '@/lib/featureWeightText';
import { webviewSnapshot, ensurePaneUsageFresh } from '@/lib/paneUsage';
import { useLocale, useT } from '@/hooks/useT';
import { useTopics } from '@/contexts/TopicsContext';
import { useNativePaneMemoryEvictionEnabled, useNativePaneMemoryPressure } from '@/state/nativePaneMemory';
import { useNativeGitStatusEnabled } from '@/state/nativeGitStatus';
import { useNativeFileTreeEnabled } from '@/state/nativeFileTree';
import { loadSettings, SETTINGS_CHANGED_EVENT } from '@/lib/settings';

/**
 * HOW EACH MEASURED ROW STANDS AGAINST THE TOTAL WRITTEN ABOVE IT.
 *
 * These rows are megabytes and they read like a column you can add up. They do
 * not add up, and nothing said so: the sessions are measured INSIDE the
 * terminal bridge (their pids are its descendants and the bridge's walk counts
 * them, `fleet-usage.ts`), the browser panes are webviews of the shell and so
 * are inside «L'app», and the agents' scripts are a third axis that
 * `computeTopicsFootprint` never adds to `totalMB` at all. Three rows of MB
 * that a reader sums by eye, arriving at a number that is not the one written
 * on the line above.
 *
 * It is written on the ROW and not in the label because the labels
 * (`featureUsage.ts`) are the names of the things; this is their relation to a
 * number that lives in another component, and it is translated, which the
 * labels are not yet.
 */
const SCOPE_NOTE: Record<string, string> = {
  'fleet.root.pty-bridge': 'perf.inventory.includesSessions',
  'fleet.sessions': 'perf.inventory.insideBridge',
  'shell.browserPanes': 'perf.inventory.insideApp',
  'fleet.scripts': 'perf.inventory.outsideTotal',
};

/** The per-project rows are built at read time (one id per path), so they are
 *  matched by prefix. They are sessions, so they sit inside the bridge exactly
 *  like the row they were split out of. */
export function scopeNote(id: string): string | undefined {
  if (id.startsWith('fleet.project.')) return 'perf.inventory.insideBridge';
  return SCOPE_NOTE[id];
}

export function usePerfPanel(active = true) {
  const tr = useT();
  const locale = useLocale();
  // When the bridge in use started. It outlives every server restart, so the
  // one answering can be days older than the code on disk and than the switch
  // below: the date is what says why a change has not arrived yet.
  const bridgeSince = (startedAt?: string | null) => startedAt
    ? tr('perf.ptyBridge.since', { date: new Date(startedAt).toLocaleDateString(locale, { day: 'numeric', month: 'numeric' }) })
    : null;
  const [rustBridgeEnabled, setRustBridgeEnabled] = useState(() => loadSettings().rustPtyBridgeEnabled);
  const [rustFrontEnabled, setRustFrontEnabled] = useState(() => loadSettings().rustFrontEnabled);
  const [rustGateEnabled, setRustGateEnabled] = useState(() => loadSettings().rustGateEnabled);
  useEffect(() => {
    const update = () => {
      setRustBridgeEnabled(loadSettings().rustPtyBridgeEnabled);
      setRustFrontEnabled(loadSettings().rustFrontEnabled);
      setRustGateEnabled(loadSettings().rustGateEnabled);
    };
    window.addEventListener(SETTINGS_CHANGED_EVENT, update);
    return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, update);
  }, []);
  // WHICH FOLDERS ARE PROJECTS, from the topics that name one. The server can
  // attribute a session to a working directory, and a working directory is not
  // a project just because something runs in it: measured on the live machine,
  // four shells in $HOME hold 1.3 GB and would invent a project out of the home
  // folder. Only a path this installation already treats as a project is
  // allowed to stand in - see `progettiNoti` in `featureUsage.ts`.
  const topics = useTopics();
  const knownProjects = useMemo(() => {
    const paths = new Set<string>();
    for (const id in topics) {
      const p = topics[id]?.projectPath;
      if (p) paths.add(p);
    }
    return paths;
  }, [topics]);
  const fps = useFps();
  const history = useFpsHistory();
  const perf = usePerfMetrics(active);
  // Self-poll at 3s, only while `active`: the fast poll (PC load + top CPU
  // processes) is "live, only while you're looking".
  const { status, error: statusError, refresh } = useSystemStatus(active, 3000);

  const avg = history.length
    ? Math.round(history.reduce((s, d) => s + d.fps, 0) / history.length)
    : 0;

  const accelerated = perf?.gpu.accelerated;

  // `perf.partial` is true only where the shell can't attribute its child
  // processes (Windows/Linux); on macOS these figures now cover the whole app.
  // `perf?.memory` (not just `perf`): a renderer running ahead of an un-rebuilt
  // shell gets a payload without `memory`, so guard the whole block.
  const fleet = status?.server.fleet;
  const mem = perf?.memory ?? null;
  const isPartial = perf?.partial ?? false;

  // One calculator for the shell and the server, smoothed over time: the user
  // card reads the same one, so the two can never say different numbers.
  const footprint = computeTopicsFootprint({
    deviceMB: mem?.totalMB ?? null,
    deviceProcessCount: mem?.processCount ?? 0,
    devicePartial: isPartial,
    deviceCpu: perf?.cpu.total ?? null,
    serverMB: fleet?.memoryMB ?? status?.server.memoryMB ?? null,
    serverProcessCount: fleet?.processCount ?? (status?.server ? 1 : 0),
    serverMetric: fleet?.memMetric ?? 'rss',
    serverCpu: fleet?.cpuPercent ?? null,
    scriptsMB: fleet?.scriptsMB ?? 0,
    scriptsProcessCount: fleet?.scriptsProcessCount ?? 0,
    sampleKey: status?.timestamp,
  });

  const serverSideMemMB = footprint.serverMB;
  const serverSideProcs = footprint.serverProcessCount;
  // THE TILDE LEFT THE NUMBER. It meant "this total covers one half of the app"
  // (a phone, or a device reading that only sees the shell) and it was the one
  // abbreviation on the panel that the panel never explained: the legend lives
  // in another surface's tooltip. A `~` glued to a digit reads as a typo. The
  // fact is still declared, in words, next to the process count above - see
  // `perf.partialReading`.

  const serverSideTitle = fleet
    ? tr('perf.serverTitleFleet', { n: fleet.processCount })
      + fleet.roots
          .filter(r => r.kind !== 'server' && r.processCount > 0)
          .map(r => tr('perf.serverTitleRoot', { kind: r.kind, procs: r.processCount, mb: r.memoryMB }))
          .join('')
      + `${status?.server ? tr('perf.serverTitleHeap', { mb: status.server.heapUsedMB }) : ''}`
    : tr('perf.serverTitleSingle') + `${status?.server ? tr('perf.serverTitleHeapShort', { mb: status.server.heapUsedMB }) : ''}`;

  // How much of the footprint the OS has had to compress or swap out. Measured at
  // 6937 MB footprint against 610 MB resident with ~20 browser panes open — the
  // paging that ratio implies, not the GPU, is what makes the UI stutter, so it
  // gets said out loud instead of hiding behind a healthy-looking resident figure.
  const compressedMB = mem && !isPartial ? Math.max(0, mem.totalMB - mem.residentMB) : 0;

  // Bottleneck verdict — only the unambiguous calls. We no longer guess "PC
  // saturated by other processes": the top-process list below shows the actual
  // culprits, so the user reads it directly instead of being told.
  //
  // The DECISION is in `scegliVerdetto` (verdict.ts), pure and tested; here are
  // only its words and its colour.
  const pick = scegliVerdetto({
    accelerated: perf ? (accelerated ?? null) : null,
    compressedMB: isPartial ? null : compressedMB,
    totalMB: mem && !isPartial ? mem.totalMB : null,
    residentMB: mem && !isPartial ? mem.residentMB : null,
    totalCpu: footprint.totalCpu,
  });
  const verdict: { text: string; color: string } | null =
    pick === null ? null
    : pick.tipo === 'noAccel' ? { text: tr('perf.verdict.noAccel'), color: 'text-red-500' }
    : pick.tipo === 'compressed' ? { text: tr('perf.verdict.compressed', { gb: pick.gb }), color: 'text-amber-500' }
    : pick.tipo === 'mostlySwapped' ? { text: tr('perf.verdict.mostlySwapped', { pct: pick.pct, mb: pick.mb }), color: 'text-app-text-muted' }
    : { text: tr('perf.verdict.loaded'), color: 'text-amber-500' };

  // No "Fluido" line in the good case: the FPS headline + sparkline above
  // already say it. The verdict only speaks up when there's a real problem.

  // What holds the number is collected only while somebody looks (RES-ATTR-04).
  useEffect(() => { if (active) ensurePaneUsageFresh(); }, [active, status?.timestamp]);
  const weightEntries = useFeatureWeights(active, {
    sessioni: fleet?.sessions ?? [],
    browser: webviewSnapshot(),
    radici: fleet?.roots ?? [],
    scriptsMB: fleet?.scriptsMB ?? 0,
    scriptsProcessCount: fleet?.scriptsProcessCount ?? 0,
    knownProjects,
  }, status?.timestamp);
  const measuredVisibleEntries = vociPerNatura(weightEntries, 'misurato');
  const memoryEvictionEnabled = useNativePaneMemoryEvictionEnabled();
  const nativeGitEnabled = useNativeGitStatusEnabled();
  const nativeGit = status?.nativeGit;
  const nativeFileTreeEnabled = useNativeFileTreeEnabled();
  const nativeFileTree = status?.nativeFileTree;
  const memoryPressure = useNativePaneMemoryPressure();
  const heldVisibleEntries = vociPerNatura(weightEntries, 'trattenuto');

  return {
    status, statusError, refresh, fps, history, avg, perf, mem, isPartial, footprint, compressedMB, verdict,
    serverSideMemMB, serverSideProcs, serverSideTitle, weightEntries, measuredVisibleEntries, heldVisibleEntries,
    bridgeSince, memoryEvictionEnabled, memoryPressure, nativeGit, nativeGitEnabled, nativeFileTree,
    nativeFileTreeEnabled, rustBridgeEnabled, rustFrontEnabled, rustGateEnabled,
  };
}
