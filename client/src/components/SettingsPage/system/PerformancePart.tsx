/**
 * PERFORMANCE: the three figures with their recent history, the whole computer,
 * what holds the memory, the sites kept live, the browser and engine switches
 * and the facts of this installation. The figures and switches are the ones of
 * the menu's level (`usePerfPanel`); they are read only while `seen`.
 */
import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-perf-words';
import { useSyncExternalStore } from 'react';
import { useLocale, useT } from '../../../hooks/useT';
import { useFpsActive } from '../../../lib/fpsMonitor';
import { formatCpuPercent } from '../../../hooks/usePerfMetrics';
import { DANGER_TEXT, WARNING_TEXT } from '../../../lib/popoverStyles';
import { quantitaBreve, rigaVoce } from '../../../lib/featureWeightText';
import { formatMemoryMB } from '../../../lib/formatMemory';
import { forgetKeptSite, keptSites, subscribeKeptSites } from '../../../lib/keptSites';
import { machineMemPct } from '../../../lib/machineBusy';
import { saveSettings, loadSettings } from '../../../lib/settings';
import { setNativeFileTreeEnabled } from '../../../state/nativeFileTree';
import { setNativeGitStatusEnabled } from '../../../state/nativeGitStatus';
import { setNativePaneMemoryEvictionEnabled } from '../../../state/nativePaneMemory';
import { usePaneStore } from '../../../state/pane/store';
import { Button } from '../../../ui/primitives/Button';
import { LoadingState } from '../../../ui/primitives/States';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { MachineBusyLine } from '../../Shared/MachineBusyLine';
import { NotRead } from '../../Shared/NotRead';
import { BrowserStoreReapRows } from '../../Sidebar/BrowserStoreReapRows';
import { useInteractionFacts } from '../../Sidebar/useInteractionFacts';
import { SwitchRow } from '../../Sidebar/PreferenceRow';
import { RefreshRateRow } from '../../Sidebar/RefreshRateRow';
import { scopeNote, usePerfPanel } from '../../Sidebar/usePerfPanel';
import type { useDiskSpace } from '../../Settings/useDiskSpace';
import { size } from '../../Settings/diskFormat';
import '../../../lib/i18n-surface-words';
import { useTrail } from './loadTrail';
import { Said, ShareBar, SubHead } from './rows';

export function PerformancePart({ seen, disk }: { seen: boolean; disk: ReturnType<typeof useDiskSpace> }) {
  const tr = useT();
  const locale = useLocale();
  useFpsActive(seen);
  const p = usePerfPanel(seen);
  const { status, footprint, fps, history, avg, mem, isPartial, verdict } = p;
  const cpuTrail = useTrail('cpu', footprint.totalCpu, status?.timestamp);
  const memoryTrail = useTrail('memory', footprint.totalMB, status?.timestamp);
  const interaction = useInteractionFacts();
  const sites = useSyncExternalStore(subscribeKeptSites, keptSites, keptSites);
  const openTabs = usePaneStore((s) => Object.keys(s.panes).length);
  const volume = disk.disks?.map.volumes[0];
  const machine = status?.machine;
  const machineCpu = machine?.machineCpuPct ?? null;
  const machineMem = machineMemPct(machine);
  const share = (n: number | null) => (n === null ? tr('settingsSystem.perf.notMeasured') : `${Math.round(n)}%`);
  const unread = !status && !!p.statusError;
  const cpuOf = (pct: number | null) => (pct === null ? null : tr('perf.cpuTotal', { pct: formatCpuPercent(pct) }));
  const spawns = status?.processSpawns;
  const spawnCount = (group: Record<string, number>) => Object.values(group).reduce((total, n) => total + n, 0);
  const bridge = status?.server.ptyBridge;
  const nextBridge = tr(`perf.ptyBridge.${bridge?.implementation ?? 'unknown'}`);

  return (
    <div className="flex flex-col gap-7" data-testid="settings-performance">
      <SettingGroup title={tr('settingsPage.item.performance')} plain>
        {unread ? (
          <div className="rounded-lg border border-app-border"><NotRead source={{ state: 'failed', reread: p.refresh }} testId="settings-perf-retry" /></div>
        ) : !status ? (
          <div className="rounded-lg border border-app-border"><LoadingState compact lines={2} title={tr('freshness.reading')} /></div>
        ) : (
          <div className="grid gap-3 @xl:grid-cols-3">
            <Figure
              id="fps" name={tr('settingsSystem.perf.fluidity')} value={fps ? `${fps} fps` : tr('perf.na')}
              points={history.map((h) => h.fps)} floor={60} note={tr('settingsSystem.perf.fluidityNote', { n: avg || '-' })}
            />
            <Figure
              id="cpu" name={tr('settingsSystem.perf.cpu')} value={footprint.totalCpu === null ? tr('perf.na') : `${formatCpuPercent(footprint.totalCpu)}%`}
              points={cpuTrail} floor={25} note={tr('settingsSystem.perf.cpuNote')}
            />
            <Figure
              id="memory" name={tr('settingsSystem.perf.memory')} title={!mem ? undefined : tr(isPartial ? 'perf.memShellTitle' : mem.metric === 'footprint' ? 'perf.memFootprintTitle' : 'perf.memRssTitle', { n: mem.processCount })} value={footprint.totalMB === null ? tr('perf.na') : formatMemoryMB(footprint.totalMB)}
              points={memoryTrail} floor={0}
              note={isPartial ? tr('settingsSystem.perf.partial')
                : mem && footprint.serverMB !== null ? tr('settingsSystem.perf.memoryNote', { app: formatMemoryMB(mem.totalMB), agents: formatMemoryMB(footprint.serverMB) })
                : tr('settingsSystem.perf.memoryServer')}
            />
          </div>
        )}
        {verdict && <p data-testid="perf-verdict" className={`mt-2 text-compact font-medium ${inkOf(verdict.color)}`}>{verdict.text}</p>}
      </SettingGroup>

      <SettingGroup title={tr('settingsSystem.perf.whole')} description={tr('settingsSystem.perf.wholeHint')}>
        <div className="px-3.5 py-2.5" data-testid="perf-machine-busy">
          <MachineBusyLine shares={status?.machine} bar={false} />
        </div>
        <Share id="cpu" name={tr('settingsSystem.perf.cpu')} pct={machineCpu} value={share(machineCpu)} />
        <Share id="memory" name={tr('settingsSystem.perf.memory')} pct={machineMem} value={share(machineMem)} />
        <Share
          id="disk" name={tr('settingsSystem.perf.disk')}
          pct={volume && volume.totalBytes > 0 ? (volume.usedBytes / volume.totalBytes) * 100 : null}
          value={volume ? tr('settingsSystem.perf.diskFree', { free: size(volume.freeBytes) }) : tr('settingsSystem.perf.notMeasured')}
        />
      </SettingGroup>

      {status && (
        <SettingGroup
          title={tr('settingsSystem.perf.split')}
          description={[tr('perf.procCount', { n: footprint.totalProcessCount }), footprint.memPartial || footprint.cpuPartial ? tr('perf.partialReading') : null].filter(Boolean).join(' · ')}
        >
          <Fact
            testId="settings-split-app" name={tr('perf.tileApp')} title={tr('perf.tileAppTitle')}
            value={[mem ? formatMemoryMB(mem.totalMB) : tr('perf.na'), cpuOf(footprint.deviceCpu)].filter(Boolean).join(' · ')}
          />
          <Fact
            testId="settings-split-agents" name={tr('perf.tileAgents', { n: p.serverSideProcs })} title={p.serverSideTitle}
            value={[p.serverSideMemMB !== null ? formatMemoryMB(p.serverSideMemMB) : tr('perf.na'), cpuOf(footprint.serverCpu)].filter(Boolean).join(' · ')}
          />
          {mem && !isPartial && (
            <Fact
              testId="settings-split-resident" name={tr('settingsSystem.perf.resident')}
              value={[tr('perf.residentInline', { mb: mem.residentMB }), p.compressedMB > 0 ? tr('perf.compressedInline', { n: p.compressedMB }) : null].filter(Boolean).join(' ')}
            />
          )}
        </SettingGroup>
      )}

      <SettingGroup title={tr('settingsSystem.perf.response')}>
        <RefreshRateRow />
        <div data-testid="perf-interaction">
          <Fact name={tr('settingsSystem.perf.slowest')} value={interaction.worst.text} valueClass={inkOf(interaction.worst.color)} testId="perf-interaction-worst" />
          {interaction.p95 && <p data-testid="perf-interaction-p95" className="px-3.5 pb-2 text-compact tabular-nums text-app-text-secondary">{interaction.p95}</p>}
        </div>
        <Fact name={tr('settingsSystem.perf.storage')} value={interaction.storage.text} valueClass={inkOf(interaction.storage.color)} testId="perf-storage" />
      </SettingGroup>

      {p.weightEntries.length > 0 && (
        <SettingGroup title={tr('settingsSystem.perf.held')} description={tr('settingsSystem.perf.heldHint')}>
          <div data-testid="perf-inventory" className="divide-y divide-app-border">
            {p.measuredVisibleEntries.map((v) => (
              <Fact
                key={v.id} testId="perf-inventory-row" title={rigaVoce(v)}
                name={<>{v.labelKey ? tr(v.labelKey) : v.label}{scopeNote(v.id) && <span className="text-app-text-secondary"> {tr(scopeNote(v.id)!)}</span>}</>}
                value={v.errore ? tr('perf.inventory.unmeasured') : formatMemoryMB(v.peso.memoryMB ?? 0)}
              />
            ))}
            {/* Counts, not megabytes: said over them, or two columns of numbers read as one. */}
            {p.heldVisibleEntries.length > 0 && <SubHead>{tr('perf.inventory.heldHeading')}</SubHead>}
            {p.heldVisibleEntries.map((v) => (
              <Fact key={v.id} testId="perf-inventory-row" title={rigaVoce(v)} name={v.label} value={v.errore ? tr('perf.inventory.unmeasured') : quantitaBreve(v)} />
            ))}
          </div>
        </SettingGroup>
      )}

      <SettingGroup title={tr('settingsSystem.perf.sites')} description={tr('settingsSystem.perf.sitesHint')}>
        {sites.length === 0 && <Said testId="settings-sites-empty">{tr('settingsSystem.perf.sitesEmpty')}</Said>}
        {sites.map((origin) => {
          const name = origin.replace(/^https?:\/\//, '');
          return (
            <div key={origin} data-testid="kept-site" className="flex min-h-13 items-center gap-3 px-3.5 py-2">
              <span className="min-w-0 flex-1 truncate text-prose text-app-text" title={origin}>{name}</span>
              <Button variant="outline" size="compact" className="coarse:h-11" testId="kept-site-forget" label={tr('settingsSystem.perf.offName', { name })} onClick={() => forgetKeptSite(origin)}>
                {tr('settingsSystem.perf.off')}
              </Button>
            </div>
          );
        })}
      </SettingGroup>

      <SettingGroup title={tr('settingsSystem.perf.browserMemory')}>
        <SwitchRow
          label={tr('browser.memoryEviction.setting')}
          hint={tr(p.memoryPressure ? 'browser.memoryEviction.stateShort' : 'browser.memoryEviction.stateNormal')}
          checked={p.memoryEvictionEnabled}
          onChange={setNativePaneMemoryEvictionEnabled}
          testId="perf-native-pane-memory"
        />
        <BrowserStoreReapRows />
      </SettingGroup>

      <SettingGroup title={tr('settingsSystem.perf.engines')} description={tr('settingsSystem.perf.enginesHint')}>
        <SwitchRow
          label={tr('perf.nativeGit.setting')}
          hint={tr(!p.nativeGit ? 'perf.nativeGit.checking' : !p.nativeGit.enabled ? 'perf.nativeGit.disabled' : !p.nativeGit.loaded ? 'perf.nativeGit.unavailable' : 'perf.nativeGit.active', { n: p.nativeGit?.calls ?? 0 })}
          checked={p.nativeGitEnabled}
          onChange={setNativeGitStatusEnabled}
          testId="perf-native-git-status"
        />
        <SwitchRow
          label={tr('perf.nativeFileTree.setting')}
          hint={tr(!p.nativeFileTree ? 'perf.nativeFileTree.checking' : !p.nativeFileTree.enabled ? 'perf.nativeFileTree.disabled' : !p.nativeFileTree.loaded ? 'perf.nativeFileTree.unavailable' : 'perf.nativeFileTree.active', { n: p.nativeFileTree?.calls ?? 0 })}
          checked={p.nativeFileTreeEnabled}
          onChange={setNativeFileTreeEnabled}
          testId="perf-native-file-tree"
        />
        <SwitchRow
          label={tr('perf.ptyBridge.setting')}
          hint={tr('perf.ptyBridge.state', { name: nextBridge, reason: [tr(`perf.ptyBridge.reason.${bridge?.reason ?? 'notConnected'}`), p.bridgeSince(bridge?.startedAt)].filter(Boolean).join(', '), next: tr('perf.ptyBridge.nextStart') })}
          checked={p.rustBridgeEnabled}
          onChange={(checked) => saveSettings({ ...loadSettings(), rustPtyBridgeEnabled: checked })}
          testId="perf-rust-pty-bridge"
        />
        <SwitchRow
          label={tr('perf.rustFront.setting')}
          hint={status?.server.rustFront
            ? tr('perf.rustFront.state', { name: status.server.rustFront === 'serving' ? 'Rust' : 'Bun', reason: tr(`perf.rustFront.reason.${status.server.rustFront}`) })
            : tr('perf.rustFront.hint')}
          checked={p.rustFrontEnabled}
          onChange={(checked) => saveSettings({ ...loadSettings(), rustFrontEnabled: checked })}
          testId="perf-rust-front"
        />
        {p.rustFrontEnabled && (
          <SwitchRow
            label={tr('perf.rustGate.setting')}
            hint={tr('perf.rustGate.hint')}
            checked={p.rustGateEnabled}
            onChange={(checked) => saveSettings({ ...loadSettings(), rustGateEnabled: checked })}
            testId="perf-rust-gate"
          />
        )}
      </SettingGroup>

      <SettingGroup title={tr('settingsSystem.perf.facts')}>
        <Fact name={tr('settingsSystem.perf.openTabs')} value={String(openTabs)} testId="settings-fact-tabs" />
        {status && (
          <Fact name={tr('settingsSystem.perf.archived')} testId="settings-fact-archived" value={tr('settingsSystem.perf.archivedOf', { n: status.topics.totalCount - status.topics.activeCount, total: status.topics.totalCount })} />
        )}
        {bridge && (
          <Fact
            testId="perf-pty-bridge" name={tr('settingsSystem.perf.bridge')}
            title={[bridge.connected ? tr('perf.ptyBridge.connected') : tr('perf.ptyBridge.disconnected'), bridge.path].filter(Boolean).join('\n')}
            value={[tr('perf.ptyBridge.line', { name: nextBridge, reason: tr(`perf.ptyBridge.reason.${bridge.reason}`) }), p.bridgeSince(bridge.startedAt)].filter(Boolean).join(' · ')}
          />
        )}
        {spawns && (
          <Fact
            testId="perf-process-spawns" name={tr('settingsSystem.perf.spawns')}
            title={Object.entries(spawns.counts).flatMap(([kind, causes]) => Object.entries(causes).map(([cause, n]) => `${kind}/${cause}: ${n}`)).join('\n') || tr('perf.spawns.none')}
            value={tr('perf.spawns.line', {
              min: spawns.windowMinutes,
              rows: ([
                [tr('perf.spawns.gitStatus'), spawnCount(spawns.counts.gitStatus)], ['fetch', spawnCount(spawns.counts.gitFetch)],
                ['lsof', spawnCount(spawns.counts.lsof)], ['vm_stat', spawnCount(spawns.counts.vmStat)], [tr('perf.spawns.other'), spawnCount(spawns.counts.other)],
              ] as const).map(([label, n]) => `${label} ${n.toLocaleString(locale)}`).join(' · '),
            })}
          />
        )}
      </SettingGroup>
    </div>
  );
}

/** The menu's alarm colours, in the inks that stay legible on a light page. */
function inkOf(color: string): string | undefined {
  if (color.includes('red')) return DANGER_TEXT;
  if (color.includes('amber')) return WARNING_TEXT;
  return undefined;
}

/** One figure with its recent history; `floor` is the smallest top of its scale. */
function Figure({ id, name, title, value, points, floor, note }: { id: string; name: string; title?: string; value: string; points: number[]; floor: number; note: string }) {
  const tr = useT();
  const top = Math.max(floor, ...points, 1);
  return (
    <div data-testid={`settings-figure-${id}`} title={title} className="flex min-w-0 flex-col gap-2 rounded-lg border border-app-border bg-surface px-3.5 py-3">
      <div>
        <p className="text-compact text-app-text-secondary">{name}</p>
        <p className="truncate text-display font-semibold leading-tight tabular-nums text-app-text">{value}</p>
      </div>
      <div className="flex h-10 items-end justify-end gap-px" role="img" aria-label={tr('settingsSystem.perf.history', { name })} data-points={points.length}>
        {points.slice(-30).map((point, i) => (
          <span key={i} className="max-w-2 flex-1 rounded-xs bg-app-border" style={{ height: `${Math.max(4, (point / top) * 100)}%` }} />
        ))}
      </div>
      <p className="text-mini text-app-text-secondary">{note}</p>
    </div>
  );
}

function Share({ id, name, pct, value }: { id: string; name: string; pct: number | null; value: string }) {
  return (
    <div data-testid={`settings-whole-${id}`} className="flex min-h-13 items-center gap-3 px-3.5 py-2">
      <span className="w-24 flex-none truncate text-prose text-app-text">{name}</span>
      <span className="min-w-0 flex-1"><ShareBar pct={pct} /></span>
      <span className="flex-none text-right text-compact font-semibold tabular-nums text-app-text">{value}</span>
    </div>
  );
}

/** A line that only says something: its name, then the figure or the sentence. */
function Fact({ name, value, valueClass, title, testId }: { name: React.ReactNode; value: string; valueClass?: string; title?: string; testId?: string }) {
  return (
    <div data-testid={testId} title={title} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2">
      <span className="min-w-0 flex-1 basis-32 break-words text-prose text-app-text">{name}</span>
      <span className={`min-w-0 break-words text-compact tabular-nums ${valueClass ?? 'text-app-text-secondary'}`}>{value}</span>
    </div>
  );
}
