import { lazy, Suspense, useDeferredValue, useState } from 'react';
import { useDashboard } from '../../hooks/useDashboard';
import { useHubEverRead } from '../../state/hubLive';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import DASHBOARD_IT from '../../lib/i18n-dashboard-it';
import DASHBOARD_EN from '../../lib/i18n-dashboard-en';
import type { UsageRange } from '../../hooks/useProjectUsage';
import { KPICardGrid } from './KPICardGrid';
import { TimeSeriesChart } from './TimeSeriesChart';
import { RangeSelector } from './RangeSelector';
import { Gauge } from 'lucide-react';
import type { WSMessage } from '../../types';
import { Spinner } from '../Shared/Spinner';
import { atTopAttrs } from '../../lib/doorSheet';
import { TitleCommands } from '../Layout/TitleCommands';
import { lazyWarm } from '../../lib/lazyWarm';
import { loadPeopleUsageBox, loadProjectUsagePanel } from '../../state/pane/panePreload';

// The hub's half of «Consumi» and the usage per project: chunks of their own,
// fetched only where they are drawn (HUBBR-12).
const HubUsageSection = lazy(async () => {
  const { HubUsageSection: Section } = await import('./HubUsageSection');
  return { default: Section };
});
const ProjectUsagePanel = lazyWarm(loadProjectUsagePanel, (m) => m.ProjectUsagePanel);
const PeopleUsageBox = lazyWarm(loadPeopleUsageBox, (m) => m.PeopleUsageBox);

// The pane's strings travel with its chunk, before its first render.
addCatalogue('it', DASHBOARD_IT);
addCatalogue('en', DASHBOARD_EN);

const METRIC_OPTIONS = ['throughput', 'tokens', 'cost', 'errors'] as const;

interface DashboardPaneProps {
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
}

export function DashboardPane({ onMessage }: DashboardPaneProps) {
  const tr = useT();
  const hubPresent = useHubEverRead();
  // The pane's frame paints first; the cards, the chart and the usage boxes follow in a background
  // render that React can interrupt. Mounting all of them in the click's own commit was most of the
  // click-to-ink time of opening the pane (card f69a0e01).
  const bodyReady = useDeferredValue(true, false);
  // The spacer of the bottom keys comes with the body: drawn under an empty pane it sits near the top,
  // and the body pushing it away is a layout shift on a phone.
  const paneClass = `under-chrome under-chrome-scroll ${bodyReady ? 'scroll-under-chrome ' : ''}flex-1 flex flex-col min-h-0 overflow-auto`;
  // The usage per project's window outlives a refresh of the numbers: it is the person's choice.
  const [usageRange, setUsageRange] = useState<UsageRange>('all');
  const {
    kpis,
    timeSeries,
    loading,
    error,
    selectedMetric,
    setSelectedMetric,
    range,
    setRange,
  } = useDashboard(onMessage);

  const chartCard = (
    <div data-testid="dashboard-chart" className="bg-surface border border-app-border rounded-lg p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5">
          {METRIC_OPTIONS.map((metric) => (
            <button
              key={metric}
              onClick={() => setSelectedMetric(metric)}
              className={`tap-expand-y px-2 py-0.5 text-mini rounded transition-colors ${
                selectedMetric === metric
                  ? 'bg-primary/10 text-primary font-medium'
                  : 'text-app-text-muted hover:text-app-text hover:bg-app-hover'
              }`}
            >
              {tr(`dashboard.metric.${metric}`)}
            </button>
          ))}
        </div>
        <RangeSelector value={range} onChange={setRange} />
      </div>
      <TimeSeriesChart points={timeSeries} metric={selectedMetric} height={200} />
    </div>
  );
  // WHAT EACH PROJECT HAS COST in Topics' own chats and board: it left the
  // System level and lives here, hub or not (HUBBR-12).
  const usagePanel = (
    <Suspense fallback={<div className="p-3 text-mini text-app-text-muted">{tr('common.loading')}</div>}>
      <ProjectUsagePanel range={usageRange} onRange={setUsageRange} />
    </Suspense>
  );
  const projectUsage = (
    <section data-testid="dashboard-project-usage" className="bg-surface border border-app-border rounded-lg">
      <div className="flex items-center gap-1.75 border-b border-app-border-subtle px-3 py-2.25">
        <Gauge size={13} className="text-app-text-muted" aria-hidden="true" />
        <h2 className="m-0 flex-1 text-compact font-semibold text-app-text">{tr('usage.perProject')}</h2>
      </div>
      {usagePanel}
    </section>
  );

  // WHO SPENT the weekly quota, person by person (channel senders included).
  const peopleUsage = (
    <Suspense fallback={null}>
      <PeopleUsageBox />
    </Suspense>
  );

  // WITH THE HUB the Dashboard is «Consumi»: three answers, and what is drawn
  // above waits inside its closed technical details (USAGE-40).
  if (hubPresent) {
    return (
      <div data-testid="dashboard-pane" {...atTopAttrs} className={paneClass}>
        {bodyReady && (
          <Suspense fallback={null}>
            <HubUsageSection kpis={kpis} slots={{ chart: chartCard, people: peopleUsage, projects: usagePanel }} />
          </Suspense>
        )}
      </div>
    );
  }

  // NO FIRST-LOAD SPINNER, AND NO FULL-PANE ERROR SCREEN.
  //
  // Both used to replace the whole body, so the pane was one small glyph in an
  // empty rectangle until two fetches answered and then grew nine KPI cards and
  // a 200px chart in a single frame. The layout is now always the same layout:
  // the cards draw the dash that `KPICard` already means by "no source", the
  // chart box keeps its height, and the numbers land inside a geometry that
  // never moved. `useDashboard` seeds them from the local snapshot, so on a
  // return they are there on the first frame.
  return (
    <div data-testid="dashboard-pane" {...atTopAttrs} className={paneClass}>
      <h1 className="sr-only">{tr('usage.open')}</h1>
      <TitleCommands className="flex flex-shrink-0 items-center justify-end gap-1.5 px-4 pt-3">
        {() => (
          <>
            {/* The refresh glyph keeps its box when it is not spinning. Mounting
                it only while loading pushed the label sideways every 60 seconds,
                and again on every WS update: a shift the size of an icon,
                repeated for as long as the pane stays open. */}
            {loading
              ? <Spinner size="sm" tone="current" className="text-app-text-muted" />
              : <span className="inline-block h-3 w-3 flex-shrink-0" aria-hidden="true" />}
            <span className="whitespace-nowrap text-mini text-app-text-muted">{tr('dashboard.autoRefresh')}</span>
          </>
        )}
      </TitleCommands>

      {bodyReady && (
      <div className="flex flex-col gap-4 p-4">
        {/* The one banner, whether or not numbers had landed before the failure. */}
        {error && (
          <div className="text-mini text-red-400 bg-red-500/10 border border-red-500/20 rounded px-3 py-1.5">
            {kpis ? tr('dashboard.refreshFailed', { error }) : error}
          </div>
        )}

        {/* KPI Cards */}
        <KPICardGrid kpis={kpis} />

        {chartCard}
        {peopleUsage}
        {projectUsage}
      </div>
      )}
    </div>
  );
}
