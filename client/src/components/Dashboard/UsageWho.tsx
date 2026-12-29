/**
 * Who is using it? (USAGE-40) One list, looked at by project, account, model
 * or person: the same points grouped four ways, so the total never moves when
 * the view changes. What has no name keeps its own row, last.
 */
import { useState } from 'react';
import { Bot, CircleHelp, Cpu, EyeOff, Folder, FolderOpen, Hand, KeyRound, MessageSquare, Package, UserRound, type LucideIcon } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { QUOTA_USE_DAYS, QUOTA_USE_VIEWS, type QuotaUse, type QuotaUseDays, type QuotaUsePart, type QuotaUseRow, type QuotaUseView } from '../../../../shared/quota-use';
import { foldRows, percentsOf } from '../../lib/quotaUse';
import type { HubUsage, ProjectShare } from '../../lib/hubUsage';
import type { ReadSource } from '../../lib/readState';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import { NotRead } from '../Shared/NotRead';
import { Segmented } from '../Shared/Segmented';
import { Select } from '../Shared/Select';
import { CARD } from './hubUsageUi';
import { modelName, tokensShort, weeksText, whenText, type Tr } from './hubUsageFormat';
import { Facts, MeterBar, Name, OpenRow, PartRow, QUIET, WHO_GRID } from './UsageRows';

const VIEW_ICON: Record<QuotaUseView, LucideIcon> = { project: Folder, account: KeyRound, model: Cpu, person: UserRound };
const PART_ICON: Record<QuotaUsePart['kind'], LucideIcon> = { hand: Hand, auto: Bot, current: KeyRound, before: KeyRound, project: Folder, request: MessageSquare, none: CircleHelp, rest: Package };

/** On a phone or a tablet the period is words and an arrow; the 44 px the finger needs are there, unseen. */
const PLAIN_PERIOD = '@max-2xl:border-transparent! @max-2xl:bg-transparent! @max-2xl:px-0! @max-2xl:text-compact! @max-2xl:text-app-text-secondary coarse:border-transparent! coarse:bg-transparent! coarse:px-1! coarse:text-compact! coarse:text-app-text-secondary';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function UsageWho({ use, source, days, onDays, projects, activeAccount, knownAccounts, usage }: {
  use: QuotaUse | null; source: ReadSource; days: QuotaUseDays; onDays: (d: QuotaUseDays) => void;
  projects: ProjectShare[]; activeAccount: string | null; knownAccounts: string[] | null; usage: HubUsage | null;
}) {
  const tr = useT();
  const locale = useLocale();
  const [view, setView] = useState<QuotaUseView>('project');
  const [open, setOpen] = useState<string | null>(null);
  const [folded, setFolded] = useState(true);
  const rows = use?.views[view] ?? [];
  const { head, folded: more, tail } = foldRows(rows);
  // Whole percents are shared out once over every row, folded ones included: what is on screen adds up.
  const percents = new Map(percentsOf(rows, use?.total ?? 0).map((p, i) => [rows[i]!, p]));
  const top = Math.max(1, ...head.map((r) => r.points), ...tail.map((r) => r.points));
  const row = (r: QuotaUseRow) => {
    const key = `${r.kind}:${r.key ?? ''}`;
    return <WhoRow key={key} row={r} view={view} days={days} pct={percents.get(r) ?? 0} top={top} open={open === key} onToggle={() => setOpen(open === key ? null : key)}
      project={projects.find((p) => same(p.name, r.name) || same(p.title, r.name)) ?? null} activeAccount={activeAccount} knownAccounts={knownAccounts} usage={usage} locale={locale} tr={tr} />;
  };
  let body;
  if (source.state !== 'ok' || !use) body = <div className="min-h-54 border-t border-app-border-subtle"><NotRead source={source} lines={5} title={tr('quotaUse.who.failed')} /></div>;
  else if (!use.read) body = <p data-testid="usage-who-unread" className={`m-0 border-t border-app-border-subtle px-3 py-3.5 text-compact ${QUIET}`}>{tr('quotaUse.who.neverRead')}</p>;
  else if (use.total <= 0) {
    body = (
      <div data-testid="usage-who-empty" className="border-t border-app-border-subtle px-3 py-3.5 text-compact">
        <b className="block font-semibold">{tr(`quotaUse.who.none.${days}`)}</b><span className={QUIET}>{tr('quotaUse.who.noneHint')}</span>
      </div>
    );
  } else {
    body = (
      <div data-testid="usage-who-rows" className="@container/who">
        <p className="m-0 border-t border-app-border-subtle py-1.25 pl-7 pr-3 text-mini text-app-text-muted">{tr('quotaUse.who.unit')}</p>
        {use.readFromMs !== null && use.readFromMs > use.sinceMs && <p data-testid="usage-who-cut" className={`m-0 border-t border-app-border-subtle py-1.25 pl-7 pr-3 text-mini ${QUIET}`}>{tr('quotaUse.who.cut', { when: whenText(use.readFromMs, locale) })}</p>}
        {use.pendingDays > 0 && <p data-testid="usage-who-pending" role="status" className={`m-0 border-t border-app-border-subtle py-1.25 pl-7 pr-3 text-mini ${QUIET}`}>{tr('quotaUse.who.pending', { n: use.pendingDays })}</p>}
        <div data-testid="usage-who-total" className="flex min-h-7.5 flex-wrap items-center justify-between gap-x-3 border-t border-app-border-subtle py-1 pl-7 pr-3 text-compact font-semibold @max-lg:min-h-11">
          <span>{tr('quotaUse.who.total')}</span><span>{weeksText(use.total, tr)}</span>
        </div>
        {head.map(row)}
        {more.length > 0 && (
          <OpenRow grid={WHO_GRID} open={!folded} onToggle={() => setFolded(!folded)} testId="usage-who-more" dataKey="more">
            <Name icon={Package} open={!folded} quiet>{tr(`quotaUse.more.${view}`, { n: more.length })}</Name>
            <span className="@max-2xl/who:hidden" />
            <MeterBar pct={(100 * more.reduce((s, r) => s + r.points, 0)) / top} />
            <b className="text-right font-semibold">{share(more.reduce((s, r) => s + (percents.get(r) ?? 0), 0))}</b>
          </OpenRow>
        )}
        {!folded && more.map(row)}
        {tail.map(row)}
      </div>
    );
  }
  return (
    <section data-testid="usage-who" data-view={view} data-read={source.state} className={`${CARD} min-w-0 overflow-hidden`}>
      <div className="flex min-h-11 flex-wrap items-center gap-x-2 px-3 @max-2xl:pb-2.5 coarse:py-1">
        <h2 className="m-0 flex-1 text-prose font-semibold text-app-text-heading @max-2xl:leading-11">{tr('quotaUse.who.title')}</h2>
        <Segmented value={view} ariaLabel={tr('quotaUse.who.by')} testId="usage-view" className="@max-2xl:order-last @max-2xl:w-full"
          options={QUOTA_USE_VIEWS.map((v) => ({ value: v, label: tr(`quotaUse.view.${v}`) }))} onChange={(v) => { setView(v); setOpen(null); setFolded(true); }} />
        <Select value={String(days)} ariaLabel={tr('quotaUse.who.period')} testId="usage-period" align="right" className={`flex-none ${PLAIN_PERIOD}`}
          options={QUOTA_USE_DAYS.map((d) => ({ value: String(d), label: tr(`quotaUse.period.${d}`) }))} onChange={(v) => onDays(Number(v) as QuotaUseDays)} />
      </div>
      {body}
    </section>
  );
}

/** A row that weighs something never reads 0%. */
const share = (p: number) => (p > 0 ? `${p}%` : '<1%');

function rowName(r: QuotaUseRow, view: QuotaUseView, tr: Tr): string {
  if (r.kind !== 'item') return tr(r.kind === 'unseen' ? 'quotaUse.unseen' : `quotaUse.none.${view}`);
  return view === 'model' ? modelName(r.name, tr) : r.name;
}

function partName(p: QuotaUsePart, view: QuotaUseView, days: QuotaUseDays, tr: Tr): string {
  switch (p.kind) {
    case 'hand': case 'auto': case 'current': return tr(`quotaUse.part.${p.kind}`);
    case 'before': return tr(days === 30 ? 'quotaUse.part.beforeMany' : 'quotaUse.part.before');
    case 'none': return tr(view === 'model' ? 'quotaUse.none.project' : 'quotaUse.part.noText');
    case 'rest': return tr(view === 'person' ? 'quotaUse.part.requests' : 'quotaUse.more.project', { n: p.count });
    default: return p.name || tr('quotaUse.part.noText');
  }
}

function WhoRow({ row: r, view, days, pct, top, open, onToggle, project, activeAccount, knownAccounts, usage, locale, tr }: {
  row: QuotaUseRow; view: QuotaUseView; days: QuotaUseDays; pct: number; top: number; open: boolean; onToggle: () => void;
  project: ProjectShare | null; activeAccount: string | null; knownAccounts: string[] | null; usage: HubUsage | null; locale: string; tr: Tr;
}) {
  const [chats, setChats] = useState(false);
  const own = view === 'project' && r.kind === 'item' ? project : null;
  const over = own?.over ?? false;
  const number = (n: number) => n.toLocaleString(locale === 'it' ? 'it-IT' : 'en-US');
  const removed = view === 'account' && knownAccounts !== null && !knownAccounts.some((a) => same(a, r.name));
  const note = own && over ? tr('quotaUse.note.paused', { pct: `${number(own.budgetPct ?? 0)}%` }) : removed ? tr('quotaUse.note.removed') : view === 'account' && activeAccount !== null && same(activeAccount, r.name) ? tr('quotaUse.account.inUse') : '';
  const Icon = r.kind === 'unseen' ? EyeOff : r.kind === 'none' ? CircleHelp : view === 'project' && open ? FolderOpen : VIEW_ICON[view];
  const parts = percentsOf(r.parts, pct);
  const carried = view === 'account' ? usage?.accounts.filter((a) => same(a.key, r.name)) : view === 'model' && r.key ? usage?.models.filter((m) => m.key.toLowerCase().includes(r.key!)) : undefined;
  const tokens = carried?.reduce((s, c) => s + c.tokens, 0) ?? 0;
  const requests = view === 'account' ? carried?.reduce((s, c) => s + c.requests, 0) ?? 0 : r.calls ?? 0;
  return (
    <>
      <OpenRow grid={WHO_GRID} open={open} onToggle={onToggle} testId="usage-row" dataKey={r.key ?? r.kind}>
        <Name icon={Icon} open={open} quiet={r.kind !== 'item'} note={note} noteAt="who" warn={over}>{rowName(r, view, tr)}</Name>
        <span className={`whitespace-nowrap text-right @max-2xl/who:hidden ${over ? WARNING_TEXT : QUIET}`}>{note}</span>
        {/* No cap mark here: the hub counts a cap on the week of all the accounts together, this bar on the week of one. */}
        <MeterBar pct={(100 * r.points) / top} tone={over ? 'hot' : 'use'} />
        <b className={`text-right font-semibold ${over ? WARNING_TEXT : ''}`}>{share(pct)}</b>
      </OpenRow>
      {open && (
        <>
          {r.parts.map((p, i) => <PartRow key={`${p.kind}:${p.key ?? i}`} icon={PART_ICON[p.kind]} name={partName(p, view, days, tr)} pct={share(parts[i]!)} width={(100 * p.points) / top} />)}
          <Facts>
            {own?.what && <span className="basis-full">{own.what}</span>}
            {r.kind === 'unseen' && <span>{tr('quotaUse.unseenWhy')}</span>}
            {r.lastAtMs !== null && <span>{tr('quotaUse.fact.last', { when: whenText(r.lastAtMs, locale) })}</span>}
            {own && <span>{own.budgetPct === null ? tr('quotaUse.fact.noCap') : tr(over ? 'quotaUse.fact.capReached' : 'quotaUse.fact.cap', { pct: `${number(own.budgetPct)}%` })}</span>}
            {own && own.codex > 0 && <span>{tr('quotaUse.fact.codex', { pct: `${number(Math.round(own.codex * 10) / 10)}%` })}</span>}
            {tokens > 0 && <span>{tr('quotaUse.fact.tokens', { n: tokensShort(tokens, locale) })}</span>}
            {requests > 0 && <span>{tr('quotaUse.fact.requests', { n: number(requests) })}</span>}
            {r.chats.length > 0 && (
              <Button variant="ghost" size="sm" testId="usage-chats" expanded={chats} onClick={() => setChats(!chats)} className="tap-expand-y -mx-2">{tr('quotaUse.chats')}</Button>
            )}
          </Facts>
          {chats && r.chats.map((c) => (
            <PartRow key={c.topicId} icon={MessageSquare} name={c.title || tr('quotaUse.part.noText')} pct={share(Math.round(c.points))} width={(100 * c.points) / top}
              onOpen={() => window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: c.topicId, mode: 'permanent', reveal: true } }))} />
          ))}
        </>
      )}
    </>
  );
}
