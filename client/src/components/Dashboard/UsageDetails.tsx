/**
 * «Technical details» of the Usage page (USAGE-40): everything the page showed
 * at once before, closed until asked. Tokens and requests, the pickers that
 * narrow them with the CSV, folders and branches, Muse, where each request's
 * folder comes from, the tokens of each project since ever, requests by
 * person. The plans' yield and the board's work stay here until «Accounts and
 * quotas» and the Board show them.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, BarChart3, Bot, CheckCircle, Clock, Cpu, FolderGit2, Loader, MessageSquare, Package, ScanSearch, TrendingUp, UserRound, Wrench, type LucideIcon } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import type { DashboardKPIs } from '../../lib/api';
import {
  bucketTotals, chartLayers, museFolders, museJobs, museWeekTokens, planCostForWindow, planYield, proxyAttribution, tokenParts, type HubUsage, type HubUsageDays, type HubUsageFilter,
} from '../../lib/hubUsage';
import type { ReadSource } from '../../lib/readState';
import { STATUS_ICON } from '../../lib/statusVisual';
import { useQuotaShare } from '../../state/quotaRate';
import { FOCUS_RING } from '../../ui/shell/pressable';
import { NotRead } from '../Shared/NotRead';
import { Saving } from './HubUsageBoxes';
import { ByRepo, MuseByFolder, ProxyAttributionBox, SplitStrip, UsageFilters } from './HubUsageMore';
import { Box, CARD } from './hubUsageUi';
import { InsideRow } from './insideRow';
import { TONES, modelName, niceMax, tokensShort, type Tr } from './hubUsageFormat';
import { Chevron, QUIET } from './UsageRows';

export interface DetailReads { profiles: unknown; queue: unknown; projects: unknown; reading: boolean; sourceOf: (value: unknown) => ReadSource }

/** What the pane draws itself, in a place of its own here. */
export interface DetailSlots { chart: ReactNode; people: ReactNode; projects: ReactNode }

export function UsageDetails({ usage, reads, filter, onFilter, days, kpis, slots }: {
  usage: HubUsage | null; reads: DetailReads; filter: HubUsageFilter; onFilter: (f: HubUsageFilter) => void; days: HubUsageDays; kpis: DashboardKPIs | null; slots: DetailSlots;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  return (
    <section data-testid="usage-details" className={`${CARD} overflow-hidden`}>
      <button type="button" data-testid="usage-details-toggle" aria-expanded={open} onClick={() => setOpen(!open)}
        className={`flex h-8.5 w-full items-center gap-1.75 pl-2 pr-3 text-left text-compact hover:bg-app-hover coarse:h-11 @max-lg:h-11 ${FOCUS_RING}`}>
        <Chevron open={open} />
        <Wrench size={13} aria-hidden="true" className="flex-none text-app-text-muted" />
        <span className={open ? 'font-semibold' : ''}>{tr('quotaUse.details')}</span>
        {!open && <span className="truncate text-mini text-app-text-muted @max-lg:hidden">{tr('quotaUse.detailsHint')}</span>}
      </button>
      {open && <Inside usage={usage} reads={reads} filter={filter} onFilter={onFilter} days={days} kpis={kpis} slots={slots} tr={tr} />}
    </section>
  );
}

function Inside({ usage, reads, filter, onFilter, days, kpis, slots, tr }: Parameters<typeof UsageDetails>[0] & { tr: Tr }) {
  const locale = useLocale();
  const quotaOf = useQuotaShare();
  const source = reads.sourceOf(usage);
  const inHub = reads.sourceOf(reads.projects);
  const planCost = planCostForWindow(reads.profiles, days, filter.account);
  const ratio = usage && planCost ? planYield(usage.totals.listUsd, planCost.usd) : null;
  const ratioText = ratio === null ? null : tr('hubUsage.kpi.ratio', { ratio: ratio.toLocaleString(locale === 'it' ? 'it-IT' : 'en-US', { maximumFractionDigits: 1 }) });
  const jobs = usage ? museJobs(reads.queue, usage.sinceMs) : null;
  const number = (n: number) => n.toLocaleString(locale === 'it' ? 'it-IT' : 'en-US');
  return (
    <>
      <div className="border-t border-app-border-subtle px-3 py-2"><UsageFilters usage={usage} filter={filter} days={days} onChange={onFilter} tr={tr} /></div>
      {usage?.coverage.partial && usage.coverage.fromMs !== null && (
        <p data-testid="hub-usage-cut" className={`m-0 border-t border-app-border-subtle px-3 py-1.5 text-mini ${QUIET}`}>
          {tr('hubUsage.cut', { when: new Date(usage.coverage.fromMs).toLocaleString(locale === 'it' ? 'it-IT' : 'en-US', { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })}
        </p>
      )}
      <Detail id="tokens" icon={BarChart3} title={tr('quotaUse.detail.tokens')} meta={usage ? `${tokensShort(usage.totals.tokens, locale)}, ${tr('quotaUse.fact.requests', { n: number(usage.totals.requests) })}` : ''}>
        {source.state === 'ok' ? <SplitStrip usage={usage} tr={tr} /> : <NotRead source={source} body={tr('hubUsage.proxyDown')} />}
      </Detail>
      <Detail id="models" icon={Cpu} title={tr('quotaUse.detail.models')}><ModelChart usage={usage} source={source} locale={locale} tr={tr} /></Detail>
      <Detail id="folders" icon={FolderGit2} title={tr('quotaUse.detail.folders')} meta={tr('hubUsage.byRepoMeta')}><ByRepo usage={usage} source={source} tr={tr} /></Detail>
      <Detail id="muse" icon={Bot} title={tr('quotaUse.detail.muse')} meta={jobs === null ? '' : tr('quotaUse.detail.museJobs', { n: jobs })}>
        <MuseByFolder folders={museFolders(reads.projects)} source={inHub} tr={tr} />
      </Detail>
      <Detail id="origin" icon={ScanSearch} title={tr('quotaUse.detail.origin')}><ProxyAttributionBox data={proxyAttribution(reads.projects)} source={inHub} tr={tr} /></Detail>
      <Detail id="projects" icon={Package} title={tr('quotaUse.detail.projects')}>{slots.projects}</Detail>
      <Detail id="people" icon={UserRound} title={tr('quotaUse.detail.people')}>{slots.people}</Detail>
      <Detail id="yield" icon={TrendingUp} title={tr('hubUsage.saving')} meta={ratioText ?? ''}>
        <Saving usage={usage} planCost={planCost} ratio={ratioText} museTokens={museWeekTokens(reads.projects)} reading={reads.reading} quotaOf={quotaOf} tr={tr} />
      </Detail>
      <Detail id="board" icon={MessageSquare} title={tr('hubUsage.board')} meta={tr('hubUsage.boardMeta')}><BoardWork kpis={kpis} locale={locale} tr={tr} />{slots.chart}</Detail>
    </>
  );
}

function Detail({ id, icon: Icon, title, meta = '', children }: { id: string; icon: LucideIcon; title: string; meta?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid={`usage-detail-${id}`} aria-expanded={open} onClick={() => setOpen(!open)}
        className={`flex min-h-7.5 w-full items-center gap-1.75 border-t border-app-border-subtle pl-2 pr-3 text-left text-compact tabular-nums hover:bg-app-hover coarse:min-h-11 @max-lg:min-h-11 ${open ? 'bg-app-hover/60' : ''} ${FOCUS_RING}`}>
        <Chevron open={open} />
        <Icon size={13} aria-hidden="true" className="flex-none text-app-text-muted" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className={`flex-none ${QUIET}`}>{meta}</span>
      </button>
      {open && <div className="border-t border-app-border-subtle"><InsideRow.Provider value>{children}</InsideRow.Provider></div>}
    </>
  );
}

/** The Claude tokens per model over the window, stacked. */
function ModelChart({ usage, source, locale, tr }: { source: ReadSource; usage: HubUsage | null; locale: string; tr: Tr }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => { for (const e of entries) setWidth(e.contentRect.width); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const layers = usage ? chartLayers(usage, 'tokens') : [];
  const H = 190;
  const P = { l: 40, r: 8, t: 8, b: 20 };
  const cw = Math.max(10, width - P.l - P.r);
  const ch = H - P.t - P.b;
  const n = usage?.buckets.length ?? 0;
  const totals = usage ? usage.buckets.map((_, i) => layers.reduce((s, l) => s + (l.values[i] ?? 0), 0)) : [];
  const max = niceMax(Math.max(0, ...totals));
  const xStep = n <= 1 ? 0 : cw / (n - 1);
  const x = (i: number) => (n <= 1 ? P.l + cw / 2 : P.l + xStep * i);
  const y = (v: number) => P.t + ch - (max > 0 ? (ch * v) / max : 0);
  const fmtAxis = (v: number) => `${tokenParts(v, locale).value}${tokenParts(v, locale).unit}`;
  const displayLocale = locale === 'it' ? 'it-IT' : 'en-US';
  const label = (ms: number) => (usage?.unit === 'hour'
    ? new Date(ms).toLocaleTimeString(displayLocale, { hour: '2-digit' })
    : new Date(ms).toLocaleDateString(displayLocale, { weekday: 'short', day: 'numeric' }));
  const bucketLabel = (ms: number) => (usage?.unit === 'hour'
    ? new Date(ms).toLocaleTimeString(displayLocale, { hour: '2-digit', minute: '2-digit' })
    : new Date(ms).toLocaleDateString(displayLocale, { weekday: 'short', day: 'numeric', month: 'short' }));
  const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(cw / 70))));
  const paths: { key: string; d: string; tone: (typeof TONES)[number] }[] = [];
  let base = new Array<number>(n).fill(0);
  for (const [li, l] of layers.entries()) {
    const below = base;
    const top = below.map((b, i) => b + (l.values[i] ?? 0));
    const up = top.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' L');
    const down = below.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).reverse().join(' L');
    paths.push({ key: l.key, d: `M${up} L${down} Z`, tone: TONES[li % TONES.length]! });
    base = top;
  }
  return (
    <div data-testid="hub-usage-chart" className="px-3 pb-2 pt-1">
      <div ref={box} className="mt-1.5">
        {source.state !== 'ok' ? <div style={{ minHeight: H }}><NotRead source={source} lines={4} /></div> : usage && layers.length === 0 ? (
          <div className="flex items-center justify-center text-compact text-app-text-muted" style={{ height: H }}>{tr('hubUsage.chart.empty')}</div>
        ) : (
          <svg width={width} height={H} role="img" aria-label={tr('hubUsage.chart.tokens')} className="block">
            {[0, 1, 2, 3, 4].map((t) => {
              const v = (max * t) / 4;
              return (
                <g key={t}>
                  <line x1={P.l} x2={width - P.r} y1={y(v)} y2={y(v)} className="stroke-app-border" strokeWidth={1} />
                  <text x={P.l - 6} y={y(v) + 3} textAnchor="end" fontSize={10} className="fill-app-text-muted">{usage ? fmtAxis(v) : ''}</text>
                </g>
              );
            })}
            {usage?.buckets.map((ms, i) => (i % step === 0 || i === n - 1) && (i === n - 1 || n - 1 - i >= step / 2) ? (
              <text key={ms} x={x(i)} y={H - 5} fontSize={10} textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'} className="fill-app-text-muted">{label(ms)}</text>
            ) : null)}
            {paths.map((p) => (
              <path key={p.key} d={p.d} className={`${p.tone.fill} stroke-surface`} fillOpacity={0.9} strokeWidth={1}>
                <title>{modelName(p.key, tr)}</title>
              </path>
            ))}
            {/* One band per hour or day over the areas: hovered, it says that bucket's tokens and list price. */}
            {usage?.buckets.map((ms, i) => {
              const t = bucketTotals(usage, i);
              const half = n <= 1 ? cw / 2 : xStep / 2;
              const left = Math.max(P.l, x(i) - half);
              return (
                <rect key={ms} data-testid="hub-usage-bucket" x={left} y={P.t} width={Math.max(1, Math.min(P.l + cw, x(i) + half) - left)} height={ch}
                  fill="transparent">
                  <title>{tr('hubUsage.chart.bucket', { when: bucketLabel(ms), tokens: tokensShort(t.tokens, locale) })}</title>
                </rect>
              );
            })}
          </svg>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-3 text-mini text-app-text-muted">
        {paths.map((p) => (
          <span key={p.key} className="inline-flex items-center gap-1.25"><i className={`inline-block h-2 w-2 rounded-[2px] ${p.tone.bg}`} />{modelName(p.key, tr)}</span>
        ))}
      </div>
    </div>
  );
}

/** The board's KPIs of the Dashboard, compact: what the board did, next to what it cost. */
function BoardWork({ kpis, locale, tr }: { kpis: DashboardKPIs | null; locale: string; tr: Tr }) {
  const oneDecimal = (v: number) => v.toLocaleString(locale === 'it' ? 'it-IT' : 'en-US', { maximumFractionDigits: 1 });
  const cells: Array<{ key: string; icon: ReactNode; label: string; value: string | null; empty?: boolean }> = [
    { key: 'doneToday', icon: <CheckCircle size={12} />, label: tr('hubUsage.board.doneToday'), value: kpis ? String(kpis.throughputDay) : null },
    { key: 'doneWeek', icon: <CheckCircle size={12} />, label: tr('hubUsage.board.doneWeek'), value: kpis ? String(kpis.throughputWeek) : null },
    { key: 'cycle', icon: <Clock size={12} />, label: tr('hubUsage.board.cycle'), value: kpis ? tr('hubUsage.hours', { n: oneDecimal(kpis.avgCycleTimeHours) }) : null },
    { key: 'wip', icon: <Loader size={12} />, label: tr('hubUsage.board.wip'), value: kpis ? String(kpis.wipCount) : null },
    { key: 'errors', icon: <AlertTriangle size={12} />, label: tr('hubUsage.board.errors'), value: kpis ? `${oneDecimal(kpis.errorRate * 100)}%` : null },
    { key: 'approvals', icon: <STATUS_ICON.wait size={12} />, label: tr('hubUsage.board.approvals'), value: kpis ? (kpis.pendingApprovals > 0 ? String(kpis.pendingApprovals) : tr('hubUsage.board.none')) : null, empty: kpis?.pendingApprovals === 0 },
  ];
  return (
    <Box testId="hub-usage-board" icon={<BarChart3 size={13} />} title={tr('hubUsage.board')} meta={tr('hubUsage.boardMeta')}>
      <div className="grid grid-cols-6 tabular-nums @max-4xl:grid-cols-3 @max-2xl:grid-cols-2">
        {cells.map((c) => (
          <div key={c.key} className="flex flex-col gap-0.5 border-l border-app-border-subtle px-3 py-2 first:border-l-0">
            <span className="flex items-center gap-1 truncate text-mini text-app-text-muted"><span aria-hidden="true">{c.icon}</span>{c.label}</span>
            <b className={`text-prose font-semibold ${c.empty ? 'font-normal text-app-text-muted' : 'text-app-text'}`}>{c.value ?? '-'}</b>
          </div>
        ))}
      </div>
    </Box>
  );
}
