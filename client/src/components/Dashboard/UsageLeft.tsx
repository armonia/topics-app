/**
 * How much is left, and does it last until it renews? (USAGE-40)
 *
 * One sentence and one sign over the accounts that count: the one in use, the
 * next, and whatever ends before its week does. The rest is one tap away. The
 * sentence promises only what was read: with few or old readings it says so.
 */
import { useState } from 'react';
import { CircleCheck, CircleHelp, TriangleAlert } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { weekElapsedPct, type ClaudeAccount, type MeteredProvider } from '../../lib/accountQuotas';
import { foldedLeft, tanksOf, type QuotaAnswer } from '../../lib/quotaUse';
import type { ReadSource } from '../../lib/readState';
import { SUCCESS_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import type { QuotaUsePace } from '../../../../shared/quota-use';
import { NotRead } from '../Shared/NotRead';
import { CARD } from './hubUsageUi';
import { dayClock, soonText, whenText, type Tr } from './hubUsageFormat';
import { Facts, MeterBar, Name, OpenRow, QUIET } from './UsageRows';

const GRID = 'grid grid-cols-[minmax(0,1fr)_96px_230px_76px_74px_128px_100px] items-center gap-x-3.5 pl-2 pr-3 @max-4xl:grid-cols-[minmax(0,1fr)_150px_72px_122px] @max-4xl:gap-x-3 @max-xl:grid-cols-[minmax(0,1fr)_92px]';
const WIDE = '@max-4xl:hidden';
const NOT_PHONE = '@max-xl:hidden';

/** The mark on the bars: how much of the week has gone by. */
function Tick() {
  return <span aria-hidden="true" className="mx-1 inline-block h-2.5 w-0.5 rounded-full bg-app-text align-middle" />;
}

function said(answer: QuotaAnswer, pace: QuotaUsePace | null, switches: boolean, others: string[], now: number, locale: string, tr: Tr): { sign: 'ok' | 'warn' | 'none'; title: string; body: string } {
  if (answer.kind === 'unknown') {
    const last = pace?.lastReadMs ?? null;
    return {
      sign: 'none', title: tr('quotaUse.left.unknown'),
      body: answer.why === 'week' ? tr('quotaUse.left.unknownWeek') : pace === null ? tr('quotaUse.left.unknownPace') : last !== null && now - last > 60 * 60_000
        ? tr('quotaUse.left.unknownOld', { when: whenText(last, locale) }) : tr('quotaUse.left.unknownFew', { n: pace.hoursRead }),
    };
  }
  if (answer.kind === 'ends') {
    const back = answer.backAtMs === null ? '' : tr('quotaUse.left.back', { when: dayClock(answer.backAtMs, locale), n: Math.max(1, Math.round((answer.backAtMs - answer.dryAtMs) / 3_600_000)) });
    return {
      sign: 'warn', title: answer.dryAtMs <= now ? tr('quotaUse.left.gone') : tr('quotaUse.left.ends', { when: soonText(answer.dryAtMs, now, locale, tr) }),
      body: [back, others.length ? tr(others.length > 1 ? 'quotaUse.left.others' : 'quotaUse.left.other', { names: others.join(tr('quotaUse.and')) }) : ''].filter(Boolean).join(' '),
    };
  }
  const { label, endsAtMs, resetsAtMs, next, holds } = answer.first;
  const name = label;
  if (endsAtMs !== null && next !== null) {
    const when = endsAtMs <= now ? null : soonText(endsAtMs, now, locale, tr);
    const then = holds !== null && holds !== next
      ? tr(switches ? 'quotaUse.left.thenHolds' : 'quotaUse.left.thenYouHolds', { holds })
      : tr(switches ? 'quotaUse.left.then' : 'quotaUse.left.thenYou', { next });
    return { sign: 'ok', title: tr('quotaUse.left.lasts'), body: when ? tr('quotaUse.left.firstEnds', { name, when, then }) : tr('quotaUse.left.firstGone', { name, then }) };
  }
  return { sign: 'ok', title: tr('quotaUse.left.lasts'), body: resetsAtMs === null ? '' : tr('quotaUse.left.spare', { name, when: dayClock(resetsAtMs, locale) }) };
}

interface Line { key: string; name: string; note: string; week: number | null; elapsed: number | null; fiveH: number | null; endsAtMs: number | null; soon: boolean; lasts: boolean; resetsAtMs: number | null; plan: string | null }

export function UsageLeft({ accounts, metered, answer, pace, switches, source, now }: {
  accounts: ClaudeAccount[] | null; metered: MeteredProvider[]; answer: QuotaAnswer | null; pace: QuotaUsePace | null; switches: boolean; source: ReadSource; now: number;
}) {
  const tr = useT();
  const locale = useLocale();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) => setOpen((prev) => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; });
  if (source.state !== 'ok' || !accounts || !answer) {
    return (
      <section data-testid="usage-left" data-read={source.state} className={`${CARD} min-h-47.5 @max-xl:min-h-60`}>
        <NotRead source={source} lines={4} title={tr('quotaUse.left.failed')} />
      </section>
    );
  }
  const endsAt = answer.kind === 'unknown' ? new Map<string, number>() : answer.forecast.endsAt;
  const spare = metered.filter((m) => m.week !== null && m.week < 100 && !m.loginDead);
  const { sign, title, body } = said(answer, pace, switches, spare.map((m) => tr(`quotaUse.provider.${m.provider}`)), now, locale, tr);
  const order = tanksOf(accounts).map((t) => t.label);
  const next = answer.kind === 'lasts' ? answer.first.next : order[1] ?? null;
  const holds = answer.kind === 'lasts' ? answer.first.holds : null;
  const stateNote = (a: ClaudeAccount) => a.active ? tr('quotaUse.account.inUse') : a.state === 'off' || a.state === 'expired' ? tr(`quotaUse.account.${a.state}`)
    : a.label === next ? tr('quotaUse.account.next') : a.week === null ? tr('quotaUse.account.unread') : '';
  // With several accounts in turn, one ending before its renewal is the plan working: amber is for the end that is near, or for all of them.
  const endsSoon = (at: number | undefined) => at !== undefined && (answer.kind === 'ends' || at - now < 24 * 3_600_000);
  const line = (a: ClaudeAccount): Line => ({
    key: a.name, name: a.label, note: stateNote(a), week: a.week?.pct ?? null, elapsed: weekElapsedPct(a.week?.resetsAtMs ?? null, now), fiveH: a.fiveH?.pct ?? null,
    endsAtMs: endsAt.get(a.label) ?? null, soon: endsSoon(endsAt.get(a.label)), lasts: answer.kind !== 'unknown' && order.includes(a.label), resetsAtMs: a.week?.resetsAtMs ?? null, plan: a.plan,
  });
  const counts = (a: ClaudeAccount) => a.active || a.label === next || a.label === holds || (answer.kind === 'ends' && order.includes(a.label));
  const shown = [...accounts].filter(counts).sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label)).map(line);
  const others = [
    ...accounts.filter((a) => !counts(a)).map(line),
    ...metered.map((m): Line => ({
      key: m.provider, name: tr(`quotaUse.provider.${m.provider}`), note: '', week: m.week, elapsed: m.elapsedPct, fiveH: m.fiveH, endsAtMs: null, soon: false, lasts: false, resetsAtMs: m.weekResetsAtMs, plan: null,
    })),
  ];
  const Sign = sign === 'ok' ? CircleCheck : sign === 'warn' ? TriangleAlert : CircleHelp;
  const row = (l: Line) => <AccountRow key={l.key} line={l} open={open.has(l.key)} onToggle={() => toggle(l.key)} now={now} locale={locale} tr={tr} />;
  const rest = foldedLeft(others.map((l) => l.week));
  const restOpen = open.has('others');
  return (
    <section data-testid="usage-left" data-answer={answer.kind} data-read="ok" className={`${CARD} overflow-hidden`}>
      <div className="flex gap-2.5 px-3 pb-2.75 pt-3">
        <Sign size={20} aria-hidden="true" className={`mt-0.5 flex-none ${sign === 'ok' ? SUCCESS_TEXT : sign === 'warn' ? WARNING_TEXT : 'text-app-text-muted'}`} />
        <div className="min-w-0">
          <h2 data-testid="usage-left-title" className="m-0 text-headline font-semibold text-app-text-heading">{title}</h2>
          {body && <p data-testid="usage-left-body" className={`m-0 mt-0.5 text-compact ${QUIET}`}>{body}</p>}
        </div>
      </div>
      <div className={`${GRID} h-6.5 border-t border-app-border-subtle text-mini text-app-text-muted ${NOT_PHONE}`}>
        <span className="pl-5">{tr('quotaUse.col.account')}</span>
        <span className={WIDE} />
        <span className="truncate">{tr('quotaUse.col.used')}<span className={WIDE}>, <Tick />{tr('quotaUse.col.elapsed')}</span></span>
        <span className="text-right">{tr('quotaUse.col.left')}</span>
        <span className={`text-right ${WIDE}`}>{tr('quotaUse.col.fiveH')}</span>
        <span>{tr('quotaUse.col.ends')}</span>
        <span className={WIDE}>{tr('quotaUse.col.renews')}</span>
      </div>
      {shown.map(row)}
      {others.length > 0 && (
        <>
          <OpenRow grid={GRID} open={restOpen} onToggle={() => toggle('others')} testId="usage-other-accounts" dataKey="others">
            <Name open={restOpen} quiet>{tr(others.length === 1 ? 'quotaUse.otherAccount' : 'quotaUse.otherAccounts', { n: others.length })}</Name>
            <span className={WIDE} />
            <span className={NOT_PHONE} />
            <span className={`whitespace-nowrap text-right ${QUIET}`}>{rest && ('least' in rest ? tr('quotaUse.atLeast', { pct: `${rest.least}%` }) : tr('quotaUse.someLeft', { n: rest.some }))}</span>
            <span className={WIDE} /><span className={NOT_PHONE} /><span className={WIDE} />
          </OpenRow>
          {restOpen && others.map(row)}
        </>
      )}
      <p className="m-0 hidden border-t border-app-border-subtle px-3 py-1.5 text-mini text-app-text-muted @max-4xl:block"><Tick />{tr('quotaUse.elapsedLegend')}</p>
    </section>
  );
}

function AccountRow({ line: l, open, onToggle, now, locale, tr }: { line: Line; open: boolean; onToggle: () => void; now: number; locale: string; tr: Tr }) {
  const left = l.week === null ? null : `${Math.max(0, 100 - l.week)}%`;
  const hot = l.soon;
  const ends = l.week === null ? '' : l.endsAtMs === null ? (l.lasts ? tr('quotaUse.afterRenewal') : '') : l.endsAtMs <= now ? tr('quotaUse.gone') : soonText(l.endsAtMs, now, locale, tr);
  const phoneNote = [l.note, l.endsAtMs === null ? (l.lasts ? tr('quotaUse.lastsShort') : '') : l.endsAtMs <= now ? ends : tr('quotaUse.endsShort', { when: ends })].filter(Boolean).join(', ');
  const warn = hot ? WARNING_TEXT : '';
  const bar = l.week === null ? <span className="text-mini text-app-text-muted">{tr('quotaUse.notRead')}</span> : <MeterBar pct={l.week} tone={hot ? 'hot' : 'use'} mark={l.elapsed} />;
  return (
    <>
      <OpenRow grid={GRID} open={open} onToggle={onToggle} testId="usage-account" dataKey={l.name}>
        <Name open={open} note={phoneNote} warn={hot}>{l.name}</Name>
        <span className={`truncate ${QUIET} ${WIDE}`}>{l.note}</span>
        <span className={NOT_PHONE}>{bar}</span>
        <b className={`text-right font-semibold ${warn} ${NOT_PHONE}`}>{left}</b>
        <span className={`text-right ${QUIET} ${WIDE}`}>{l.fiveH === null ? '' : `${Math.max(0, 100 - l.fiveH)}%`}</span>
        <span className={`truncate ${hot ? warn : QUIET} ${NOT_PHONE}`}>{ends}</span>
        <span className={`truncate ${QUIET} ${WIDE}`}>{l.resetsAtMs === null ? '' : dayClock(l.resetsAtMs, locale)}</span>
        <span className="hidden text-right @max-xl:block">
          {left !== null && <b className={`mb-1.25 block font-semibold ${warn}`}>{tr('quotaUse.leftShort', { pct: left })}</b>}
          {bar}
        </span>
      </OpenRow>
      {open && (
        <Facts>
          {l.plan && <span>{l.plan}</span>}
          <span>{l.fiveH === null ? tr('quotaUse.fact.fiveHNone') : tr('quotaUse.fact.fiveH', { pct: `${Math.max(0, 100 - l.fiveH)}%` })}</span>
          <span>{l.resetsAtMs === null ? tr('quotaUse.fact.renewsNone') : tr('quotaUse.fact.renews', { when: dayClock(l.resetsAtMs, locale) })}</span>
        </Facts>
      )}
    </>
  );
}
