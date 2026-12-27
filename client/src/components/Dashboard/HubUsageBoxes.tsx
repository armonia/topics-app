/**
 * The breakdown boxes of «Consumi» (hub-smistamento, HUBBR-12): per model and
 * per account with tokens and list price, per project with the cap you set
 * and, opened, who made its week, and the saving against the list price with
 * the curve of the plans paying for themselves.
 */
import { useState, type ReactNode } from 'react';
import { Cpu, FolderOpen, PauseCircle, TrendingUp, UserRound } from 'lucide-react';
import { useLocale } from '../../hooks/useT';
import { meteredProviders, type QuotaWindow } from '../../lib/accountQuotas';
import {
  accountShares, headAndRest, projectShares, savingCurve, sharePct, tokenParts,
  type HubUsage, type PlanCost, type ProjectDetail, type ProjectShare, type QuotaReadingRow,
} from '../../lib/hubUsage';
import type { ReadSource } from '../../lib/readState';
import { ACTIVE_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { PartialRead } from '../Shared/NotRead';
import { Bar, Box, CHIP, FIGURE_COL, LINE, MoreRows, NAME_COL } from './hubUsageUi';
import { HOT_AT, modelName, pctText, toneAt, tokensShort, whenText, type Tr } from './hubUsageFormat';

type QuotaOf = (usd: number) => string;

const SHARE_COL = 'w-14 flex-none text-right text-mini text-app-text-muted';

export function ByModel({ usage, quotaOf, tr, source }: { source?: ReadSource; usage: HubUsage | null; quotaOf: QuotaOf; tr: Tr }) {
  const locale = useLocale();
  // Every model, as the hub listed them: the ones past the fourth share the chart's last tone.
  const rows = usage ? usage.models : [];
  return (
    <Box testId="hub-usage-models" icon={<Cpu size={13} />} title={tr('hubUsage.byModel')} meta={tr('hubUsage.byModelMeta')} source={source}>
      {usage && rows.length === 0 && <p className="px-3 py-2 text-mini text-app-text-muted">{tr('hubUsage.noData')}</p>}
      {rows.map((m, i) => (
        <div key={m.key} data-testid="hub-usage-model-row" data-model={m.key} className={`${LINE} tabular-nums`}>
          <span className={`${NAME_COL} flex items-center gap-1.5 text-app-text`}>
            <i className={`h-2 w-2 flex-none rounded-[2px] ${toneAt(i).bg}`} />
            <span className="truncate">{modelName(m.key, tr)}</span>
          </span>
          <Bar pct={usage ? sharePct(m, usage) : 0} tone={toneAt(i).bg} />
          <span className={FIGURE_COL}><b className="font-semibold text-app-text">{usage ? sharePct(m, usage) : 0}%</b> · {tokensShort(m.tokens, locale)}</span>
          <span className={SHARE_COL} data-testid="hub-usage-model-share" title={tr('hubUsage.listTitle')}>{quotaOf(m.listUsd)}</span>
        </div>
      ))}
    </Box>
  );
}

function QuotaRow({ label, pct }: { label: string; pct: number | null }) {
  if (pct === null) return null;
  const hot = pct >= HOT_AT;
  return (
    <div className="flex h-5 items-center gap-2 tabular-nums">
      <span className="w-9 flex-none text-mini text-app-text-muted">{label}</span>
      <Bar pct={pct} hot={hot} />
      <span className={`w-9 flex-none text-right text-mini ${hot ? WARNING_TEXT : 'text-app-text-muted'}`}>{pct}%</span>
    </div>
  );
}

const windowPct = (w: QuotaWindow | null) => (w ? w.pct : null);

/** What an account carried is said in tokens: its week is READ right below, and an estimate beside a reading contradicts it. */
export function ByAccount({ profiles, usage, pace, gates, tr, readings = null, source }: { source?: ReadSource; readings?: QuotaReadingRow[] | null; profiles: unknown; usage: HubUsage | null; pace: unknown; gates: unknown; tr: Tr }) {
  const locale = useLocale();
  // Switched-off and removed accounts stay: what they carried is part of the window's whole.
  const accounts = accountShares(profiles, usage, readings).filter((a) => !a.disabled || a.tokens > 0);
  // One row per provider: the reader lists the active account first, the Accounts view shows the rest.
  const metered = meteredProviders(pace, gates).filter((m, i, all) => all.findIndex((o) => o.provider === m.provider) === i);
  return (
    <Box
      testId="hub-usage-accounts" icon={<UserRound size={13} />} title={tr('hubUsage.byAccount')} meta={tr('hubUsage.byAccountMeta')}
      source={accounts.length + metered.length === 0 ? source : undefined}
      foot={<>
        <span>{tr('hubUsage.rulesIn')}</span>
        <button type="button" data-testid="hub-usage-accounts-link" className={`${CHIP} bg-app-hover text-app-text-secondary hover:text-app-text`}
          onClick={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'accounts' } }))}>
          {tr('hubUsage.accountsLink')}
        </button>
      </>}
    >
      {accounts.length === 0 && metered.length === 0 && <p className="px-3 py-2 text-mini text-app-text-muted">{tr('hubUsage.noAccounts')}</p>}
      {/* Codex and Muse come from the hub: alone here, they would say that Claude has no accounts. */}
      {source && accounts.length + metered.length > 0 && <PartialRead source={source} />}
      {accounts.map((a) => (
        <div key={a.label} data-testid="hub-usage-account-row" data-account={a.label} data-state={a.removed ? 'removed' : a.disabled ? 'off' : 'on'} className="border-t border-app-border-subtle px-3 py-2 first:border-t-0">
          <div className="flex items-center gap-1.5">
            <span className={`min-w-0 flex-1 truncate text-compact ${a.removed || a.disabled ? 'text-app-text-muted' : 'text-app-text'}`}>{a.label}</span>
            {a.inUse && <span className={`${CHIP} bg-primary/10 ${ACTIVE_TEXT}`}>{tr('hubUsage.inUse')}</span>}
            {a.disabled && <span className={`${CHIP} bg-app-hover text-app-text-secondary`}>{tr('hubUsage.off')}</span>}
            {a.removed && <span className={`${CHIP} bg-app-hover text-app-text-secondary`} title={tr('hubUsage.removedTitle')}>{tr('hubUsage.removed')}</span>}
            {a.share !== null && <span className="text-mini tabular-nums text-app-text-muted" title={tr('hubUsage.shareTitle', { pct: `${a.share}%` })}>{a.share}%</span>}
          </div>
          {a.tokens > 0 && (
            <div className="flex h-5 items-center gap-1 text-mini tabular-nums text-app-text-muted" data-testid="hub-usage-account-carried">
              {tr('hubUsage.carried', { tokens: tokensShort(a.tokens, locale), n: a.requests.toLocaleString(locale === 'it' ? 'it-IT' : 'en-US') })}
            </div>
          )}
          <QuotaRow label={tr('hubUsage.fiveH')} pct={windowPct(a.fiveH)} />
          <QuotaRow label={tr('hubUsage.week')} pct={windowPct(a.week)} />
        </div>
      ))}
      {metered.map((m) => (
        <div key={m.provider} data-testid="hub-usage-metered-row" className="border-t border-app-border-subtle px-3 py-2 first:border-t-0">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-compact text-app-text">{m.provider === 'codex' ? 'Codex' : 'Muse'}</span>
            <span className={`${CHIP} bg-app-hover text-app-text-secondary`}>{tr('hubUsage.readOnly')}</span>
          </div>
          <QuotaRow label={tr('hubUsage.fiveH')} pct={m.fiveH} />
          <QuotaRow label={tr('hubUsage.week')} pct={m.week} />
        </div>
      ))}
    </Box>
  );
}

/** «15.3%»: one part of a project's Claude week, or a dash. */
function partText(p: { pct: number } | null, locale: string): string {
  return p ? pctText(p.pct, locale) : '-';
}

function ProjectRow({ row: r, detail, tr }: { row: ProjectShare; detail: ProjectDetail | undefined; tr: Tr }) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const title = [
    r.what,
    tr('hubUsage.projectTitle', { claude: pctText(r.claude, locale), codex: pctText(r.codex, locale), muse: pctText(r.muse, locale) }),
    r.budgetPct !== null ? tr('hubUsage.projectCapTitle', { cap: pctText(r.budgetPct, locale) }) : '',
  ].filter(Boolean).join(' · ');
  const num = (n: number) => n.toLocaleString(locale === 'it' ? 'it-IT' : 'en-US');
  return (
    <>
      <button type="button" data-testid="hub-usage-project-row" data-project={r.name} data-over={r.over ? 'true' : undefined} aria-expanded={open}
        onClick={() => setOpen((v) => !v)} className={`${LINE} w-full text-left tabular-nums hover:bg-app-hover`} title={title}>
        <span className={`${NAME_COL} flex items-center gap-1 text-app-text`}>
          <span className="truncate">{r.title}</span>
          {r.over && <PauseCircle size={12} className={`flex-none ${WARNING_TEXT}`} aria-hidden="true" />}
        </span>
        <Bar pct={r.shown} hot={r.over} cap={r.budgetPct} />
        <span className={FIGURE_COL}>
          <b className={`font-semibold ${r.over ? WARNING_TEXT : 'text-app-text'}`}>{pctText(r.shown, locale)}</b>{r.budgetPct !== null ? ` / ${pctText(r.budgetPct, locale)}` : ''}
        </span>
      </button>
      {open && (
        <div data-testid="hub-usage-project-detail" className="flex flex-col gap-0.5 border-t border-app-border-subtle bg-app-hover/40 px-3 py-1.5 text-mini tabular-nums text-app-text-muted">
          {r.what && <span className="text-app-text-secondary">{r.what}</span>}
          {detail ? (
            <>
              <span>{tr('hubUsage.detail.line', { n: num(detail.requests), tokens: tokensShort(detail.tokens, locale), when: detail.lastAt ? whenText(detail.lastAt, locale) : '-' })}</span>
              <span data-testid="hub-usage-detail-personal">{tr('hubUsage.detail.personal')} {partText(detail.personal, locale)}</span>
              {r.codex > 0 && <span data-testid="hub-usage-detail-codex">{tr('hubUsage.detail.codex')} {pctText(r.codex, locale)}</span>}
              <span data-testid="hub-usage-detail-topics">{tr('hubUsage.detail.topics')} {partText(detail.topics, locale)}</span>
            </>
          ) : <span>{tr('hubUsage.detail.none')}</span>}
        </div>
      )}
    </>
  );
}

export function ByProject({ live, details, tr, source }: { source?: ReadSource; live: unknown; details: Map<string, ProjectDetail>; tr: Tr }) {
  const locale = useLocale();
  const { head, rest } = headAndRest(projectShares(live));
  return (
    <Box
      testId="hub-usage-projects" icon={<FolderOpen size={13} />} title={tr('hubUsage.byProject')} meta={tr('hubUsage.byProjectMeta')} source={source}
      foot={[...head, ...(rest?.rows ?? [])].some((r) => r.budgetPct !== null) ? <><span className="inline-block h-3 w-0.5 rounded-[1px] bg-app-text-secondary" aria-hidden="true" /><span>{tr('hubUsage.capLegend')}</span></> : undefined}
    >
      {head.length === 0 && <p className="px-3 py-2 text-mini text-app-text-muted">{tr('hubUsage.noProjects')}</p>}
      {head.map((r) => <ProjectRow key={r.name} row={r} detail={details.get(r.name)} tr={tr} />)}
      {rest && (
        <MoreRows testId="hub-usage-project-rest" label={tr('hubUsage.rest', { n: rest.count })} figure={<b className="font-semibold text-app-text">{pctText(rest.total, locale)}</b>}>
          {rest.rows.map((r) => <ProjectRow key={r.name} row={r} detail={details.get(r.name)} tr={tr} />)}
        </MoreRows>
      )}
    </Box>
  );
}

/** The list price summed day by day against what the plans cost so far: where the plans paid for themselves. */
function SavingCurve({ usage, planUsd, tr }: { usage: HubUsage; planUsd: number; tr: Tr }) {
  const curve = savingCurve(usage, planUsd);
  if (curve.length === 0) return null;
  const W = 600;
  const H = 96;
  const top = Math.max(1e-9, ...curve.map((p) => Math.max(p.list, p.plan)));
  const x = (i: number) => (curve.length <= 1 ? W / 2 : (i / (curve.length - 1)) * W);
  const y = (v: number) => H - 3 - (v / top) * (H - 8);
  const line = (k: 'list' | 'plan') => curve.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join(' ');
  return (
    <div data-testid="hub-usage-saving-curve" className="border-t border-app-border-subtle px-3 pb-2 pt-2">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-24 w-full" role="img" aria-label={tr('hubUsage.curve.aria')}>
        <path d={line('list')} fill="none" className={toneAt(0).stroke} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <path d={line('plan')} fill="none" className="stroke-app-text-muted" strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-mini tabular-nums text-app-text-muted">
        <span className="inline-flex items-center gap-1"><i className={`inline-block h-0.5 w-3 ${toneAt(0).bg}`} />{tr('hubUsage.curve.list')}</span>
        <span className="inline-flex items-center gap-1"><i className="inline-block h-0 w-3 border-t border-dashed border-app-text-muted" />{tr('hubUsage.curve.plan')}</span>
      </div>
    </div>
  );
}

export function Saving({ usage, planCost, ratio, museTokens, reading = false, quotaOf, tr }: {
  usage: HubUsage | null; planCost: PlanCost | null; ratio: string | null; museTokens: number | null; reading?: boolean; quotaOf: QuotaOf; tr: Tr;
}) {
  const locale = useLocale();
  const m = museTokens === null ? null : tokenParts(museTokens, locale);
  let curve: ReactNode = null;
  if (usage && planCost) curve = <SavingCurve usage={usage} planUsd={planCost.usd} tr={tr} />;
  return (
    <Box testId="hub-usage-saving" icon={<TrendingUp size={13} />} title={tr('hubUsage.saving')} meta={tr('hubUsage.savingMeta')}>
      <div className="grid grid-cols-2 gap-4 px-3 py-2.5 tabular-nums @max-2xl:grid-cols-1">
        <div>
          <div className="text-mini text-app-text-muted">{tr('hubUsage.savingClaude')}</div>
          <div className="text-title font-semibold text-app-text">{ratio ?? '-'} <span className="text-mini font-normal text-app-text-muted">{tr('hubUsage.saved')}</span></div>
          {usage && planCost && <div className="text-mini text-app-text-muted">{tr('hubUsage.savingLine', { share: quotaOf(usage.totals.listUsd), n: planCost.plans })}</div>}
          {planCost && planCost.unpriced > 0 && <div className="text-mini text-app-text-muted">{tr('hubUsage.unpriced', { n: planCost.unpriced })}</div>}
        </div>
        <div>
          <div className="text-mini text-app-text-muted">{tr('hubUsage.savingMuse')}</div>
          {m ? (
            <>
              <div className="text-title font-semibold text-app-text">{m.value}{m.unit} <span className="text-mini font-normal text-app-text-muted">{tr('hubUsage.museTokens')}</span></div>
              <div className="text-mini text-app-text-muted">{tr('hubUsage.museLine')}</div>
            </>
          ) : <div className="text-mini text-app-text-muted">{tr(reading ? 'freshness.reading' : 'hubUsage.museNone')}</div>}
        </div>
      </div>
      {curve}
    </Box>
  );
}
