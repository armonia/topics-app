import '../../lib/i18n-perf-words';
import { Activity, HardDrive } from 'lucide-react';
import type { FpsSample } from '@/lib/fpsMonitor';
import { formatCpuPercent } from '@/hooks/usePerfMetrics';
import { MachineBusyLine } from '@/components/Shared/MachineBusyLine';
import { quantitaBreve, rigaVoce } from '@/lib/featureWeightText';
import { useT } from '@/hooks/useT';
import { formatMemoryMB } from '@/lib/formatMemory';
import { setNativePaneMemoryEvictionEnabled } from '@/state/nativePaneMemory';
import { setNativeGitStatusEnabled } from '@/state/nativeGitStatus';
import { setNativeFileTreeEnabled } from '@/state/nativeFileTree';
import { SwitchRow } from './PreferenceRow';
import { BrowserStoreReapRows } from './BrowserStoreReapRows';
import { InteractionRows } from './InteractionRows';
import { RefreshRateRow } from './RefreshRateRow';
import { loadSettings, saveSettings } from '@/lib/settings';
import { scopeNote, usePerfPanel } from './usePerfPanel';

const SPARK_W = 288;
const SPARK_H = 40;

function fpsColor(fps: number): string {
  if (fps <= 0) return 'text-app-text-muted';
  if (fps < 30) return 'text-red-500';
  if (fps < 50) return 'text-amber-500';
  return 'text-emerald-500';
}

function FpsSparkline({ data, sampling }: { data: FpsSample[]; sampling: string }) {
  if (data.length < 2) {
    return (
      <div
        className="rounded bg-elevated flex items-center justify-center text-mini text-app-text-muted"
        style={{ height: SPARK_H }}
      >
        {sampling}
      </div>
    );
  }

  // Scale to the highest observed rate but never below 60 so a steady 60fps
  // line doesn't peg the top of the chart and a 120Hz display still fits.
  const maxObserved = data.reduce((m, d) => Math.max(m, d.fps), 0);
  const ceil = Math.max(60, Math.ceil(maxObserved / 30) * 30);
  const n = data.length;
  const x = (i: number) => (i / (n - 1)) * SPARK_W;
  const y = (fps: number) => SPARK_H - (Math.min(fps, ceil) / ceil) * SPARK_H;

  const line = data.map((d, i) => `${x(i).toFixed(1)},${y(d.fps).toFixed(1)}`).join(' ');
  const area = `0,${SPARK_H} ${line} ${SPARK_W},${SPARK_H}`;
  const y60 = y(60);
  const y30 = y(30);
  const last = data[data.length - 1].fps;
  const stroke = last < 30 ? '#ef4444' : last < 50 ? '#f59e0b' : '#10b981';

  return (
    <svg
      width="100%"
      height={SPARK_H}
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      preserveAspectRatio="none"
      className="rounded bg-elevated"
    >
      {/* 60fps + 30fps reference guides */}
      <line x1="0" x2={SPARK_W} y1={y60} y2={y60} stroke="currentColor" strokeWidth="0.5" className="text-app-text-muted/30" strokeDasharray="3 3" />
      <line x1="0" x2={SPARK_W} y1={y30} y2={y30} stroke="currentColor" strokeWidth="0.5" className="text-red-500/25" strokeDasharray="3 3" />
      <polyline points={area} fill={stroke} fillOpacity="0.12" stroke="none" />
      <polyline points={line} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function PerfStat({ label, value, sub, color, title, className }: { label: string; value: string; sub?: string | null; color?: string; title?: string; className?: string }) {
  // Width is controlled by the parent grid (col-span) so the CPU row and the
  // Memory row share the same 4-column rhythm and line up vertically.
  // `sub` e' la percentuale della meta': il totale sta nella riga sopra, qui c'e'
  // da dove viene - ed e' il dettaglio per gruppo che l'anteprima non mostra.
  return (
    <div className={`flex flex-col items-center gap-0.5 px-2 py-1 rounded bg-elevated ${className ?? ''}`} title={title}>
      <span className="text-mini uppercase tracking-wide text-app-text-muted">{label}</span>
      <span className={`text-mini font-medium tabular-nums ${color ?? 'text-app-text'}`}>{value}</span>
      {sub && <span className="text-mini tabular-nums text-app-text-muted">{sub}</span>}
    </div>
  );
}

/**
 * Performance diagnostics for the status dropdown. Renders instantly (not lazy)
 * so opening the dropdown shows the live FPS history with no spinner. It answers
 * the "why is it slow?" question on two axes:
 *   • Topics — renderer FPS history + the shell process' memory/CPU (Tauri).
 *   • PC — system load average + GPU hardware-acceleration status.
 */
export function PerfSection() {
  const tr = useT();
  const {
    status, fps, history, avg, mem, isPartial, footprint, compressedMB, verdict, serverSideMemMB,
    serverSideProcs, serverSideTitle, vociPeso, measuredVisibleEntries, vociTrattenuteVisibili, bridgeSince,
    memoryEvictionEnabled, memoryPressure, nativeGit, nativeGitEnabled, nativeFileTree, nativeFileTreeEnabled,
    rustBridgeEnabled, rustFrontEnabled, rustGateEnabled,
  } = usePerfPanel();
  const totalMemMB = footprint.totalMB;

  return (
    <div className="px-2 pt-2 pb-1 space-y-2 border-b border-app-border">
      {/* THE HEADLINE, before the three questions: how busy the whole Mac is,
          in the one number every load surface says (24/09). What follows is
          the technical panel (frames, megabytes, processes) for whoever opens
          it to dig, and it stays as it was. */}
      <div className="px-0.5" data-testid="perf-machine-busy">
        <MachineBusyLine shares={status?.machine} />
      </div>
      {status?.processSpawns && (() => {
        const { counts, windowMinutes } = status.processSpawns;
        const sum = (group: Record<string, number>) => Object.values(group).reduce((total, n) => total + n, 0);
        const rows = [
          [tr('perf.spawns.gitStatus'), sum(counts.gitStatus)], ["fetch", sum(counts.gitFetch)],
          ["lsof", sum(counts.lsof)], ["vm_stat", sum(counts.vmStat)], [tr('perf.spawns.other'), sum(counts.other)],
        ] as const;
        const detail = Object.entries(counts).flatMap(([kind, causes]) =>
          Object.entries(causes).map(([cause, count]) => `${kind}/${cause}: ${count}`),
        ).join("\n");
        return <div data-testid="perf-process-spawns" title={detail || tr('perf.spawns.none')} className="px-0.5 text-mini text-app-text-muted">
          {tr('perf.spawns.line', { min: windowMinutes, rows: rows.map(([label, n]) => `${label} ${n}`).join(" · ") })}
        </div>;
      })()}
      {status?.server.ptyBridge && (() => {
        const bridge = status.server.ptyBridge;
        const name = tr(`perf.ptyBridge.${bridge.implementation}`);
        return <div
          data-testid="perf-pty-bridge"
          title={[bridge.connected ? tr('perf.ptyBridge.connected') : tr('perf.ptyBridge.disconnected'), bridge.path].filter(Boolean).join('\n')}
          className="px-0.5 text-mini text-app-text-muted"
        >{[tr('perf.ptyBridge.line', { name, reason: tr(`perf.ptyBridge.reason.${bridge.reason}`) }), bridgeSince(bridge.startedAt)].filter(Boolean).join(' · ')}</div>;
      })()}

      {/* TRE DOMANDE, IN QUEST'ORDINE. Prima erano nove blocchi di numeri con
          etichette diverse per la stessa cosa ("CPU shell", "CPU Topics",
          "Renderer", "GPU", "server-side", "Topics (shell)", "residente",
          "compressa"): segnalato come «troppa informazione messa in maniera
          confusionaria», ed era vero - ogni riga era difendibile da sola e
          insieme non rispondevano a niente.
          Adesso: 1) va veloce? 2) quanto costa? 3) c'e' qualcosa che non va?
          Il dettaglio non sparisce, scende nei tooltip: chi vuole il numero per
          processo lo trova dove si cercano i dettagli, non davanti. */}

      {/* 1 · VA VELOCE? Gli fps sono l'unica cosa che l'utente SENTE. */}
      <div>
        <div className="flex items-center justify-between px-0.5">
          <span className="flex items-center gap-1.5 text-mini text-app-text-muted">
            <Activity size={12} /> {tr('perf.q1')}
          </span>
          <span className="flex items-baseline gap-2 tabular-nums">
            <span className={`text-title font-semibold leading-none ${fpsColor(fps)}`}>{fps || '-'}</span>
            <span className="text-mini text-app-text-muted">{tr('perf.fpsAvg', { n: avg || '-' })}</span>
          </span>
        </div>
        <FpsSparkline data={history} sampling={tr('perf.sampling')} />
      </div>

      <RefreshRateRow />
      <InteractionRows />

      {/* 2 · QUANTO COSTA? UN numero, non cinque tessere.
          La somma e' quella che si andrebbe a leggere in Monitoraggio Attivita'
          se si sapesse quali processi sommare - ed e' la ragione per cui il
          conto lo fa l'app invece di lasciarlo a chi guarda. Il dettaglio
          (shell, renderer, GPU, lato server, quanto e' compresso) sta nel
          tooltip: e' la risposta alla domanda DOPO, e prima confondeva questa. */}
      <div className="space-y-1">
        <div
          data-testid="perf-cost"
          className="flex items-center justify-between px-0.5"
          title={[
            isPartial ? tr('perf.memShellTitle')
              : footprint.serverMetric === 'footprint' ? tr('perf.memFootprintTitle', { n: mem?.processCount ?? '?' })
              : tr('perf.memRssTitle'),
            serverSideTitle,
            !isPartial && mem ? tr('perf.residentInline', { mb: mem.residentMB }) : null,
            compressedMB > 0 ? tr('perf.compressedInline', { n: compressedMB }) : null,
            footprint.deviceCpu !== null ? tr('perf.cpuInline', { pct: formatCpuPercent(footprint.deviceCpu) }) : null,
            footprint.serverCpu !== null ? tr('perf.cpuServerInline', { pct: formatCpuPercent(footprint.serverCpu) }) : null,
          ].filter(Boolean).join('\n')}
        >
          <span className="flex items-center gap-1.5 text-mini text-app-text-muted">
            <HardDrive size={12} /> {tr('perf.q2')}
            {/* TEN PIXELS AND A TOKEN, not nine and an opacity. `opacity-60`
                on `--text-muted` measures 2.30:1 in light and 2.52:1 in dark,
                against the 4.5:1 that token was tuned for - and tuned at
                11-12px. This line and the inventory heading below were the two
                least readable texts on a panel whose whole job is to be read.
                `--text-faint` is the token that exists for a second rank. */}
            <span className="text-mini text-app-text-faint">
              {tr('perf.procCount', { n: footprint.totalProcessCount })}
              {footprint.memPartial || footprint.cpuPartial
                ? ` \u00b7 ${tr('perf.partialReading')}`
                : ''}
            </span>
          </span>
          {/* I CONTEGGI TOTALI COMPLESSIVI: memoria E percentuale dell'insieme,
              non di una meta'. La CPU sparisce quando non e' misurata: uno «0%»
              li' sembra una misura ed e' invece l'assenza di misura. */}
          <span className="flex items-baseline gap-2">
            <span className="tabular-nums text-prose font-semibold text-app-text">
              {totalMemMB !== null ? formatMemoryMB(totalMemMB) : '-'}
            </span>
            {footprint.totalCpu !== null && (
              <span className="tabular-nums text-mini font-medium text-app-text-muted">
                {tr('perf.cpuTotal', { pct: formatCpuPercent(footprint.totalCpu) })}
              </span>
            )}
          </span>
        </div>

        {/* DUE tessere e non cinque: «l'app che guardi» e «il lavoro che gira
            per conto tuo» sono le uniche due meta' che si possono CHIUDERE in
            modo diverso - una chiudendo pannelli, l'altra fermando sessioni.
            Renderer/GPU/altro erano tre numeri che nessuno poteva agire. */}
        <div className="grid grid-cols-2 gap-1.5">
          <PerfStat
            label={tr('perf.tileApp')}
            value={mem ? formatMemoryMB(mem.totalMB) : tr('perf.na')}
            sub={footprint.deviceCpu !== null ? tr('perf.cpuTotal', { pct: formatCpuPercent(footprint.deviceCpu) }) : null}
            color={(footprint.deviceCpu ?? 0) > 50 ? 'text-amber-500' : undefined}
            title={isPartial ? tr('perf.shellRssTitle') : tr('perf.tileAppTitle')}
          />
          <PerfStat
            label={tr('perf.tileAgents', { n: serverSideProcs })}
            value={serverSideMemMB !== null ? formatMemoryMB(serverSideMemMB) : tr('perf.na')}
            sub={footprint.serverCpu !== null ? tr('perf.cpuTotal', { pct: formatCpuPercent(footprint.serverCpu) }) : null}
            color={(footprint.serverCpu ?? 0) > 50 ? 'text-amber-500' : undefined}
            title={serverSideTitle}
          />
        </div>

        {/* 3 - IS ANYTHING WRONG? It speaks ONLY when there is a problem. The
            good case is already said by the fps above: a line reading "all
            fine" is a line you learn to skip, and on the day it says something
            else nobody reads it any more.

            IT SITS HERE, ABOVE THE INVENTORY, and not at the foot of the panel.
            It is the one line that speaks when something is broken, and down
            there it could land under as many as fifteen inventory rows, inside
            a container that scrolls and that shares 560px with the agent list:
            in the case where it is needed, it was off the screen. An alarm you
            reach by scrolling is not an alarm.

            THE «Rendering software / no GPU» ROW IS GONE: it was unreachable
            (acceleration arrives hardwired to `true`, and outside Tauri the
            metrics are null), and had it ever lit up it would have said the
            same thing as the verdict under it. It spent a row of the panel's
            tightest block in order never to appear. */}
        {verdict && (
          <div data-testid="perf-verdict" className={`px-1.5 py-0.5 text-mini font-medium ${verdict.color}`}>
            {verdict.text}
          </div>
        )}

        {/* COSA TIENE QUEL NUMERO — l'inventario per funzionalita'.
            Prende il posto della vecchia riga «le tre sessioni piu' pesanti»,
            che rispondeva alla stessa domanda ma per UNA sola categoria: le
            sessioni erano le uniche a comparire, quindi un pannello browser da
            440 MB o cinquanta task caricati non si vedevano da nessuna parte.
            Adesso le sessioni restano (in cima, perche' l'ordinamento mette il
            misurato davanti) e accanto compare tutto il resto.

            DUE NATURE, MAI SOMMATE: sopra i MB veri, sotto i conteggi. Non c'e'
            un totale che le comprenda, e non e' una dimenticanza — lo stato JS
            di una funzionalita' non e' dove sta il suo peso (misurato: 0,2 MB
            dichiarati contro 440 nel renderer), quindi convertirlo in MB per
            poterlo sommare sarebbe inventare il numero. Vedi `featureWeight.ts`. */}
        {vociPeso.length > 0 && (
          <div data-testid="perf-inventory" className="flex flex-col gap-0.5 px-0.5 text-mini text-app-text-muted">
            {measuredVisibleEntries.map(v => (
              <div key={v.id} data-testid="perf-inventory-row" className="flex items-center justify-between gap-2" title={rigaVoce(v)}>
                <span className="min-w-0 truncate">
                  {v.labelKey ? tr(v.labelKey) : v.label}
                  {scopeNote(v.id) && (
                    <span className="text-app-text-faint"> {tr(scopeNote(v.id)!)}</span>
                  )}
                </span>
                <span className="tabular-nums whitespace-nowrap text-app-text">
                  {v.errore ? tr('perf.inventory.unmeasured') : formatMemoryMB(v.peso.memoryMB ?? 0)}
                </span>
              </div>
            ))}
            {vociTrattenuteVisibili.length > 0 && (
              <>
                {/* L'intestazione compare SOLO se sotto c'e' qualcosa, e dice
                    perche' quei numeri non sono in MB: senza, due colonne
                    diverse una sopra l'altra si leggono come la stessa cosa. */}
                <div className="pt-1 text-mini uppercase tracking-wide text-app-text-faint">
                  {tr('perf.inventory.heldHeading')}
                </div>
                {vociTrattenuteVisibili.map(v => (
                  <div key={v.id} data-testid="perf-inventory-row" className="flex items-center justify-between gap-2" title={rigaVoce(v)}>
                    <span className="truncate">{v.label}</span>
                    <span className="tabular-nums whitespace-nowrap text-app-text">
                      {v.errore ? tr('perf.inventory.unmeasured') : quantitaBreve(v)}
                    </span>
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </div>

      {/* B11: the switch sits by the megabytes it acts on, and says whether
          memory is short right now, so the rule is never a silent one. */}
      <SwitchRow
        label={tr('browser.memoryEviction.setting')}
        hint={tr(memoryPressure ? 'browser.memoryEviction.stateShort' : 'browser.memoryEviction.stateNormal')}
        checked={memoryEvictionEnabled}
        onChange={setNativePaneMemoryEvictionEnabled}
        testId="perf-native-pane-memory"
      />
      {/* The other app-wide browser decision, right under this one. */}
      <BrowserStoreReapRows />
      <SwitchRow
        label={tr('perf.nativeGit.setting')}
        hint={tr(!nativeGit
          ? 'perf.nativeGit.checking'
          : !nativeGit.enabled
            ? 'perf.nativeGit.disabled'
            : !nativeGit.loaded
              ? 'perf.nativeGit.unavailable'
              : 'perf.nativeGit.active', { n: nativeGit?.calls ?? 0 })}
        checked={nativeGitEnabled}
        onChange={setNativeGitStatusEnabled}
        testId="perf-native-git-status"
      />
      <SwitchRow
        label={tr('perf.nativeFileTree.setting')}
        hint={tr(!nativeFileTree
          ? 'perf.nativeFileTree.checking'
          : !nativeFileTree.enabled
            ? 'perf.nativeFileTree.disabled'
            : !nativeFileTree.loaded
              ? 'perf.nativeFileTree.unavailable'
              : 'perf.nativeFileTree.active', { n: nativeFileTree?.calls ?? 0 })}
        checked={nativeFileTreeEnabled}
        onChange={setNativeFileTreeEnabled}
        testId="perf-native-file-tree"
      />
      {(() => {
        const bridge = status?.server.ptyBridge;
        const name = tr(`perf.ptyBridge.${bridge?.implementation ?? 'unknown'}`);
        return <SwitchRow
          label={tr('perf.ptyBridge.setting')}
          hint={tr('perf.ptyBridge.state', { name, reason: [tr(`perf.ptyBridge.reason.${bridge?.reason ?? 'notConnected'}`), bridgeSince(bridge?.startedAt)].filter(Boolean).join(', '), next: tr('perf.ptyBridge.nextStart') })}
          checked={rustBridgeEnabled}
          onChange={(checked) => saveSettings({ ...loadSettings(), rustPtyBridgeEnabled: checked })}
          testId="perf-rust-pty-bridge"
        />;
      })()}
      <SwitchRow
        label={tr('perf.rustFront.setting')}
        hint={status?.server.rustFront
          ? tr('perf.rustFront.state', { name: status.server.rustFront === 'serving' ? 'Rust' : 'Bun', reason: tr(`perf.rustFront.reason.${status.server.rustFront}`) })
          : tr('perf.rustFront.hint')}
        checked={rustFrontEnabled}
        onChange={(checked) => saveSettings({ ...loadSettings(), rustFrontEnabled: checked })}
        testId="perf-rust-front"
      />
      {rustFrontEnabled && <SwitchRow
        label={tr('perf.rustGate.setting')}
        hint={tr('perf.rustGate.hint')}
        checked={rustGateEnabled}
        onChange={(checked) => saveSettings({ ...loadSettings(), rustGateEnabled: checked })}
        testId="perf-rust-gate"
      />}
    </div>
  );
}
