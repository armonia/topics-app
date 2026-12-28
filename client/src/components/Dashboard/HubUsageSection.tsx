/**
 * CONSUMI: the Dashboard where the usage hub is part of the installation
 * (hub-smistamento, HUBBR-12; USAGE-40). Loaded as its own chunk, only then.
 *
 * The page answers three questions, in this order: how much is left and does
 * it last until it renews, who is using it, is it going faster than usual.
 * Above them only what waits for the person, with its button; below them, closed, the technical details.
 * One number has one source: the points come from `/api/usage/quota`, what is
 * left from the accounts themselves, and no estimate stands beside either.
 *
 * The truth stays in the hub and in the proxy: the writes here (a raised cap,
 * the pause of automatic work) go to the hub and the view shows what it reads
 * back. A read that fails keeps the last numbers and says since when.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, CirclePause } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import HUB_USAGE_IT from '../../lib/i18n-hub-usage-it';
import HUB_USAGE_EN from '../../lib/i18n-hub-usage-en';
import { writeHubProjectSettings } from '../../lib/hubProjectSettings';
import { useHubLive, refreshHubLive } from '../../state/hubLive';
import { startVisibleInterval } from '../../state/documentVisibility';
import { useSharedNow } from '../../state/useSharedNow';
import { HOLD_HOURS, backgroundHold, commandRequest, meteredProviders, readProxyAccounts, readProxySettings, type ClaudeAccount } from '../../lib/accountQuotas';
import { overCaps, projectShares, readHubUsage, readQuotaReadings, type HubUsage, type HubUsageDays, type HubUsageFilter, type QuotaReadingRow } from '../../lib/hubUsage';
import { quotaAnswer, readQuotaUse, type QuotaUse } from '../../lib/quotaUse';
import { NO_USAGE_FILTER, usageFilterQuery } from '../../../../shared/hub-usage';
import type { DashboardKPIs } from '../../lib/api';
import type { ReadSource } from '../../lib/readState';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { apiFetch } from '../../lib/shell/net';
import { readJson } from '../../lib/readJson';
import { Button } from '../../ui/primitives/Button';
import { DataFreshness } from '../Shared/DataFreshness';
import { ReadRetry } from '../Shared/NotRead';
import { UsageDetails, type DetailSlots } from './UsageDetails';
import { UsageLeft } from './UsageLeft';
import { UsageSpeed } from './UsageSpeed';
import { UsageWho } from './UsageWho';

// The section's strings travel with its chunk, before its first render.
addCatalogue('it', HUB_USAGE_IT);
addCatalogue('en', HUB_USAGE_EN);

/** Both counts are kept ready on the server: reading more often buys nothing. */
const POLL_MS = 60_000;
/** The pause offered when the week runs out: the longest the hub takes. */
const PAUSE_HOURS = HOLD_HOURS[2];

interface Reads {
  use: QuotaUse | null;
  useFailed: boolean;
  usage: HubUsage | null;
  profiles: unknown;
  settings: unknown;
  live: unknown;
  queue: unknown;
  projects: unknown;
  readings: QuotaReadingRow[] | null;
  at: number;
}

/** Every read of the page, again every POLL_MS while visible, after a write and on a new window. */
function useReads(days: HubUsageDays, filter: HubUsageFilter): { reads: Reads | null; reread: () => Promise<void> } {
  const [reads, setReads] = useState<Reads | null>(null);
  const alive = useRef(true);
  const round = useRef(0);
  const read = useCallback(async () => {
    const mine = ++round.current;
    const [useRaw, usageRaw, profiles, settings, live, queue, projects, readingsRaw] = await Promise.all([
      readJson(`/api/usage/quota?days=${days}`),
      readJson(`/api/hub-usage?days=${days}${usageFilterQuery(filter)}`), readJson('/api/switchboard/profiles'), readJson('/api/switchboard/settings'),
      readJson('/api/hub/live'), readJson('/api/hub/queue'), readJson('/api/hub/projects'), readJson('/api/quota-readings'),
    ]);
    if (!alive.current || mine !== round.current) return;
    const use = readQuotaUse(useRaw);
    const usage = readHubUsage(usageRaw);
    // A failed read keeps the last good one: the header says how old it is.
    setReads((prev) => ({
      use: use ?? prev?.use ?? null,
      useFailed: use === null,
      usage: usage ?? (prev?.usage?.days === days ? prev.usage : null),
      profiles: profiles ?? prev?.profiles ?? null,
      settings: settings ?? prev?.settings ?? null,
      live: live ?? prev?.live ?? null,
      queue: queue ?? prev?.queue ?? null,
      projects: projects ?? prev?.projects ?? null,
      readings: readQuotaReadings(readingsRaw) ?? prev?.readings ?? null,
      at: use || live ? Date.now() : prev?.at ?? 0,
    }));
  }, [days, filter]);
  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount, then polling: the state is set after the fetch resolves
    void read();
    const stop = startVisibleInterval(() => { void read(); void refreshHubLive(); }, POLL_MS);
    return () => { alive.current = false; stop(); };
  }, [read]);
  return { reads, reread: read };
}

/**
 * The accounts with their week. The history's percent wins over the proxy's
 * for the same window, as in «Accounts and quotas»; an account at rest has not
 * begun its week. A reading a day old says nothing about today.
 */
function withWeek(accounts: ClaudeAccount[], readings: QuotaReadingRow[] | null, now: number): ClaudeAccount[] {
  return accounts.map((a) => {
    const read = readings?.find((r) => r.provider === 'claude' && r.account.toLowerCase() === a.label.toLowerCase())?.week;
    const fresh = read && now - read.t * 1000 < 24 * 3_600_000 ? read : null;
    if (a.week) return fresh ? { ...a, week: { ...a.week, pct: Math.round(fresh.pct) } } : a;
    if (a.dormant) return { ...a, week: { pct: 0, resetsAtMs: null } };
    const resetsAtMs = fresh?.resetsAtMs ?? null;
    return fresh && (resetsAtMs === null || resetsAtMs > now) ? { ...a, week: { pct: Math.round(fresh.pct), resetsAtMs } } : a;
  });
}

export function HubUsageSection({ kpis, slots }: { kpis: DashboardKPIs | null; slots: DetailSlots }) {
  const tr = useT();
  const locale = useLocale();
  const now = useSharedNow();
  const [days, setDays] = useState<HubUsageDays>(7);
  const [filter, setFilter] = useState<HubUsageFilter>(NO_USAGE_FILTER);
  const { reads, reread } = useReads(days, filter);
  const live = useHubLive();
  const [failure, setFailure] = useState<string | null>(null);

  const again = useCallback(() => Promise.all([refreshHubLive(), reread()]), [reread]);
  // One round reads everything: a value still missing after it is a read that failed, not an absence.
  const sourceOf = (value: unknown): ReadSource => ({ state: value != null ? 'ok' : reads === null ? 'reading' : 'failed', reread: again });

  const use = reads?.use ?? null;
  const accounts = useMemo(() => {
    const read = readProxyAccounts(reads?.profiles, now);
    return read && withWeek(read.accounts, reads?.readings ?? null, now);
  }, [reads?.profiles, reads?.readings, now]);
  const metered = useMemo(() => meteredProviders(live.pace?.data, live.gates?.data, now).filter((m, i, all) => all.findIndex((o) => o.provider === m.provider) === i), [live.pace?.data, live.gates?.data, now]);
  const answer = accounts ? quotaAnswer(accounts, use?.read ? use.pace : null, now) : null;
  const projects = useMemo(() => projectShares(reads?.live), [reads?.live]);
  const pct = (v: number) => `${v.toLocaleString(locale === 'it' ? 'it-IT' : 'en-US', { maximumFractionDigits: 1 })}%`;

  const raise = async (name: string, budgetPct: number) => {
    setFailure(null);
    const r = await writeHubProjectSettings(JSON.stringify({ name, budgetPct }));
    if (!r.ok) setFailure(r.personOnly ? tr('weeklyBudget.personOnly') : tr('hubUsage.failed', { why: r.why }));
    await reread();
  };
  const pause = async () => {
    setFailure(null);
    const req = commandRequest({ kind: 'hold', hours: PAUSE_HOURS });
    try {
      const r = await apiFetch(req.path, { method: req.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req.body) });
      if (!r.ok) setFailure(tr('hubUsage.failed', { why: `HTTP ${r.status}` }));
    } catch (err) {
      setFailure(tr('hubUsage.failed', { why: err instanceof Error ? err.message : String(err) }));
    }
    await refreshHubLive();
  };
  // A pause of hours helps only when the end is near. It exists only where the hub answers its brake, and is not offered twice.
  const canPause = answer?.kind === 'ends' && answer.dryAtMs - now < 24 * 3_600_000 && live.gates?.data !== undefined && backgroundHold(live.gates.data, now) === null;
  const stale = reads !== null && (reads.useFailed || live.pace?.data === undefined);

  return (
    <div data-testid="hub-usage-section" className="@container flex flex-col">
      <header className="sticky top-0 z-[2] flex h-9.5 flex-none items-center gap-2 border-b border-app-border bg-app-bg px-4 @max-2xl:px-3">
        <BarChart3 size={14} className="flex-none text-app-text-muted" aria-hidden="true" />
        <h1 className="m-0 text-prose font-semibold text-app-text">{tr('usage.open')}</h1>
        <span className="flex-1" />
        <span className="flex items-center gap-1.5" data-testid="hub-usage-live" data-live={stale ? 'false' : 'true'}>
          <DataFreshness testId="hub-usage-freshness" at={reads === null ? null : reads.useFailed ? use?.at ?? null : reads.at || null} stale={stale} />
          {stale && <ReadRetry source={{ reread: again }} testId="hub-usage-live-again" />}
        </span>
      </header>

      <div className="flex max-w-310 flex-col gap-3 px-4 pb-6 pt-3 @max-2xl:px-3 @max-lg:gap-2.5">
        {failure && <div role="alert" data-testid="hub-usage-failure" className="rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-compact text-red-600 dark:text-red-400">{failure}</div>}
        {overCaps(projects).map((d) => (
          <Decide key={d.project.name} testId="hub-usage-decide" title={<><b>{d.project.title}</b> {tr('quotaUse.decide.cap', { pct: pct(d.cap) })}</>} hint={tr('quotaUse.decide.capHint')}
            action={tr('hubUsage.raise', { pct: pct(d.raiseTo) })} actionTestId="hub-usage-raise" onAct={() => raise(d.project.name, d.raiseTo)} />
        ))}
        {canPause && <Decide testId="usage-decide-pause" title={tr('quotaUse.decide.pause')} hint={tr('quotaUse.decide.pauseHint', { n: PAUSE_HOURS })} action={tr('quotaUse.decide.pauseAct', { n: PAUSE_HOURS })} actionTestId="usage-pause" onAct={pause} />}

        <UsageLeft accounts={accounts} metered={metered} answer={answer} pace={use?.pace ?? null} switches={readProxySettings(reads?.settings)?.autoSwitch ?? false} source={sourceOf(accounts)} now={now} />
        <div className="grid grid-cols-[minmax(0,1fr)_404px] gap-3 @max-5xl:grid-cols-1">
          <UsageWho use={use} source={sourceOf(use)} days={days} onDays={setDays} projects={projects} activeAccount={accounts?.find((a) => a.active)?.label ?? null}
            knownAccounts={accounts?.map((a) => a.label) ?? null} usage={reads?.usage?.days === days && filter === NO_USAGE_FILTER ? reads.usage : null} />
          <UsageSpeed use={use} source={sourceOf(use)} />
        </div>
        <UsageDetails usage={reads?.usage ?? null} reads={{ profiles: reads?.profiles, queue: reads?.queue, projects: reads?.projects, reading: reads === null, sourceOf }} filter={filter} onFilter={setFilter} days={days} kpis={kpis} slots={slots} />
      </div>
    </div>
  );
}

/** What waits for the person, first on the page, with its button. */
function Decide({ testId, title, hint, action, actionTestId, onAct }: { testId: string; title: React.ReactNode; hint: string; action: string; actionTestId: string; onAct: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  return (
    <section data-testid={testId} className="flex items-center gap-2.5 rounded-lg border border-amber-500/45 bg-surface bg-linear-to-r from-amber-500/7 to-amber-500/7 px-3 py-2.25 @max-lg:flex-wrap">
      <CirclePause size={18} aria-hidden="true" className={`flex-none ${WARNING_TEXT}`} />
      <div className="min-w-0 flex-1 basis-50">
        <p className="m-0 text-prose text-app-text">{title}</p>
        <p className="m-0 mt-px text-mini text-app-text-secondary">{hint}</p>
      </div>
      <Button variant="primary" testId={actionTestId} className="flex-none coarse:h-11 @max-lg:h-11 @max-lg:w-full @max-lg:justify-center"
        onClick={busy ? false : () => { setBusy(true); void onAct().finally(() => { if (alive.current) setBusy(false); }); }}>{action}</Button>
    </section>
  );
}
