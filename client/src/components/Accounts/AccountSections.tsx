/**
 * The sections of the accounts view, each on its own: the decision that is
 * yours, the stop of the background work, the plans read-only, the reserve keys,
 * the proxy's rules, the brake and the archive. The accounts tab stacks them; the
 * Agents page of Settings puts each one beside what it is about.
 */
import { Button } from '../../ui/primitives/Button';
import { useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, Archive, ArchiveRestore, ArrowDown, ArrowUp, ArrowLeftRight, CloudOff, Image as ImageIcon, Info, Lock, Pause, Play, Timer, Unlock, Wallet } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { useSharesOnly } from '../Shared/rowLook';
import { addCatalogue } from '../../lib/i18n';
import ACCOUNTS_IT from '../../lib/i18n-accounts-it';
import ACCOUNTS_EN from '../../lib/i18n-accounts-en';
import { SettingGroup, SettingLine } from '../../ui/settings/SettingList';
import { strategyLabel } from './strategyLabel';
import { usePageRows } from '../Shared/rowLook';
import { Select } from '../Shared/Select';
import { Switch } from '../Shared/Switch';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { STATUS_ICON } from '../../lib/statusVisual';
import { PLAN_DISPATCH_HOLD_AT } from '../../../../shared/provider-hold';
import { HOLD_HOURS, HOLD_STEPS, PARALLEL_STEPS, ROTATION_INTERVALS, ROTATION_STRATEGIES, SERIALIZE_DELAYS, UNLOCK_HOURS, weekElapsedPct, brakeClasses, capInput, elidesArticle, hubProse, keyMove, oneDecimal, paceLines, type AccountCommand, type ApiKey, type HotDecision, type MeteredProvider, type ProxySettings } from '../../lib/accountQuotas';
import { archivedNoteEmail, dollars, subscriptionEnded, type ArchivedAccount, type BoardAccount } from '../../lib/accountInsights';
import { BUTTON, Bar, CHIP, CHIP_TONE, CardHead, CardShell, SECTION_TITLE, type Run } from './accountCardParts';
import { type Clock } from './useAccountClock';
import { AccessAndSpend, ApiCredit, BoardExtras } from './AccountInsights';

// The view's strings travel with its chunk, before its first render.
addCatalogue('it', ACCOUNTS_IT);
addCatalogue('en', ACCOUNTS_EN);

const LIST = 'overflow-hidden rounded border border-app-border bg-app-inset';
const ROW = 'flex min-h-8.5 items-center gap-2 border-t border-app-border-subtle px-2.5 text-compact text-app-text first:border-t-0 @max-2xl:min-h-13 @max-2xl:text-prose';
const LIST_ROW = `${ROW} py-1.25`;
/** A row that carries a 26px command: 4px above and below keeps it at the 34px of the other rows. */
const COMMAND_ROW = `${ROW} py-1`;
/** The primitive's compact outline button grows with the pane's other commands on a narrow pane (BUTTON in accountCardParts). */
const COMMAND_NARROW = '@max-2xl:h-9 @max-2xl:px-3 @max-2xl:text-prose';
/** The rows of the accounts view, as wide and as tall as every other row of the Settings page. */
const PAGE_LIST = 'min-w-0 divide-y divide-app-border rounded-lg border border-app-border bg-surface [&>*]:min-h-13 [&>*]:border-t-0 [&>*]:px-3.5';

/** A titled list: the accounts tab's small heading, or a group of the Settings page. */
function Section({ icon, title, count, aside, testId, last = false, children }: {
  icon?: ReactNode;
  title: string;
  count?: number;
  aside?: string;
  testId: string;
  /** More room under it, before another block. */
  last?: boolean;
  children: ReactNode;
}) {
  const page = usePageRows();
  if (page) {
    return <SettingGroup title={title} description={aside} plain><div className={PAGE_LIST} data-testid={testId}>{children}</div></SettingGroup>;
  }
  return (
    <>
      <h2 className={SECTION_TITLE}>
        {icon}{title}{count !== undefined && <span className="font-normal tabular-nums">{count}</span>}
        {aside && <span className="ml-auto font-normal @max-2xl:ml-0 @max-2xl:w-full">{aside}</span>}
      </h2>
      <div className={last ? `${LIST} mb-3.5` : LIST} data-testid={testId}>{children}</div>
    </>
  );
}

export function Band({ testId, icon, onRetry, children }: { testId: string; icon: ReactNode; onRetry: () => Promise<void>; children: ReactNode }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  return (
    <div role="status" data-testid={testId} className={`mb-2.5 flex min-h-7 items-center gap-1.5 rounded bg-app-hover py-1 pl-2.5 pr-1 text-compact text-app-text-secondary`}>
      <span className="flex-none" aria-hidden="true">{icon}</span>
      <span className="min-w-0 flex-1 tabular-nums">{children}</span>
      <button type="button" disabled={busy} className={BUTTON} onClick={() => { setBusy(true); void onRetry().finally(() => setBusy(false)); }}>{tr('accounts.retry')}</button>
    </div>
  );
}

/**
 * «DECIDI TU»: the account in use is hot. The two moves that are yours: switch
 * to the next ready account (the proxy's switch), or stop the background work
 * so what is left of the window goes to the live chats.
 */
export function Decide({ decision: d, held, canHold, run, clock }: { decision: HotDecision; held: boolean; canHold: boolean; run: Run; clock: Clock }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const act = (c: AccountCommand) => { setBusy(true); void run(c).finally(() => setBusy(false)); };
  const span = tr(d.window === 'week' ? 'accounts.decide.week' : 'accounts.decide.fiveH');
  const title = tr(elidesArticle(d.pct) ? 'accounts.decide.titleElided' : 'accounts.decide.title', { name: d.account.label, pct: d.pct, window: span });
  const reset = d.resetsAtMs === null ? null : d.window === 'week' ? clock.dayTime(d.resetsAtMs) : clock.time(d.resetsAtMs);
  const at = PLAN_DISPATCH_HOLD_AT;
  const board = d.pct >= at ? tr('accounts.decide.boardStopped', { at }) : tr('accounts.decide.boardStops', { at });
  const holdHours = HOLD_HOURS[1];
  return (
    <>
      <h2 className={SECTION_TITLE}><STATUS_ICON.wait size={13} className={WARNING_TEXT} aria-hidden="true" />{tr('accounts.decide')}<span className="font-normal tabular-nums">1</span></h2>
      <div data-testid="accounts-decide" className="flex items-center gap-2.5 rounded border border-amber-500/45 bg-amber-500/10 px-2.5 py-2 text-app-text @max-2xl:flex-wrap">
        <AlertTriangle size={16} className={`flex-none ${WARNING_TEXT}`} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <b className="block text-prose font-semibold" data-testid="accounts-decide-title">{title}</b>
          <span className="text-compact tabular-nums text-app-text-secondary">{reset ? tr('accounts.decide.reset', { board, when: reset }) : board}</span>
        </span>
        <span className="flex flex-none flex-wrap gap-1.5 @max-2xl:w-full @max-2xl:justify-end">
          {canHold && !held && (
            <button type="button" disabled={busy} data-testid="accounts-decide-hold" className={BUTTON} onClick={() => act({ kind: 'hold', hours: holdHours })}>
              <Pause size={12} aria-hidden="true" />{tr('accounts.decide.hold', { n: holdHours })}
            </button>
          )}
          {d.switchTo && (
            <button type="button" disabled={busy} data-testid="accounts-decide-switch" className={`${BUTTON} border-primary bg-primary text-white hover:bg-primary`} onClick={() => act({ kind: 'switch', name: d.switchTo!.name })}>
              <ArrowLeftRight size={12} aria-hidden="true" />{tr('accounts.decide.switch', { name: d.switchTo.label })}
            </button>
          )}
        </span>
      </div>
    </>
  );
}

/** THE ONE COMMAND FOR EVERYBODY: no new background work for a few hours, and back. */
export function HoldRow({ until, run, clock }: { until: number | null; run: Run; clock: Clock }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const act = (c: AccountCommand) => { setBusy(true); void run(c).finally(() => setBusy(false)); };
  return (
    <div data-testid="accounts-hold" data-held={until !== null ? 'true' : 'false'} className={`${LIST} mb-1 flex flex-wrap items-center gap-2 px-2.5 py-2 text-compact ${until !== null ? 'border-amber-500/45 bg-amber-500/10' : ''}`}>
      {until !== null ? <Pause size={14} className={`flex-none ${WARNING_TEXT}`} aria-hidden="true" /> : <Timer size={14} className="flex-none text-app-text-secondary" aria-hidden="true" />}
      <span className="min-w-0 flex-1">
        <b className="block font-semibold text-app-text">{tr('accounts.hold.title')}</b>
        <span className="text-app-text-secondary tabular-nums">{until !== null ? tr('accounts.hold.on', { time: clock.time(until) }) : tr('accounts.hold.off')}</span>
      </span>
      <span className="flex flex-none flex-wrap gap-1.5">
        {until !== null
          ? <button type="button" disabled={busy} data-testid="accounts-hold-release" className={BUTTON} onClick={() => act({ kind: 'release' })}><Play size={12} aria-hidden="true" />{tr('accounts.hold.release')}</button>
          : HOLD_HOURS.map((h) => (
              <button key={h} type="button" disabled={busy} data-testid={`accounts-hold-stop-${h}`} className={BUTTON} onClick={() => act({ kind: 'hold', hours: h })}>{tr('accounts.hold.stop', { n: h })}</button>
            ))}
      </span>
    </div>
  );
}

// ── Codex and Muse, read-only ─────────────────────────────────────────────────

export function MeteredCard({ provider: m, board, run, clock }: { provider: MeteredProvider; board: BoardAccount | null; run: Run; clock: Clock }) {
  const tr = useT();
  const locale = useLocale();
  const reason = hubProse(m.brakeReason, locale);
  const [busy, setBusy] = useState(false);
  const act = async (c: AccountCommand) => { setBusy(true); await run(c); setBusy(false); };
  const name = tr(`accounts.provider.${m.provider}`);
  const sub = board?.subscription ?? null;
  const ended = sub !== null && subscriptionEnded(board);
  // An active plan says so too, in the hub's words (active, and until when if known): Codex has no plan row of its own.
  const subSay = sub !== null && !ended ? hubProse(sub.say, locale) : null;
  const chip = ended
    ? <span className={`${CHIP} ${CHIP_TONE.bad}`} data-testid="metered-subscription" data-state={sub.state}>{tr(`accounts.chip.sub.${sub.state}`)}</span>
    : m.unlockedUntil !== null
    ? <span className={`${CHIP} ${CHIP_TONE.use}`}><Unlock size={11} aria-hidden="true" />{tr('accounts.chip.unlocked')}</span>
    : m.braked
      ? <span className={`${CHIP} ${CHIP_TONE.warn}`}><Lock size={11} aria-hidden="true" />{tr('accounts.chip.braked')}</span>
      : <span className={`${CHIP} ${CHIP_TONE.quiet}`}>{m.provider === 'codex' && <ImageIcon size={11} aria-hidden="true" />}{tr('accounts.chip.readOnly')}</span>;
  const caption = ended
    ? hubProse(sub.say, locale) ?? tr(`accounts.chip.sub.${sub.state}`)
    : m.loginDead
    ? tr('accounts.metered.login', { provider: name })
    : m.unlockedUntil !== null
    ? tr('accounts.metered.unlockedUntil', { time: clock.time(m.unlockedUntil) })
    : m.braked
      ? reason
        ? tr('accounts.metered.braked', { reason })
        : m.brakedUntil !== null ? tr('accounts.metered.brakedUntil', { when: clock.dayTime(m.brakedUntil) }) : tr('accounts.metered.brakedPlain')
      : [
          m.pace !== null ? tr('accounts.metered.pace', { n: oneDecimal(m.pace, locale) }) : null,
          m.weekResetsAtMs ? tr('accounts.reset.week', { when: clock.dayTime(m.weekResetsAtMs) }) : null,
          m.stale ? tr('accounts.metered.stale') : null,
        ].filter(Boolean).join(' · ');
  return (
    <CardShell current={false} testId="metered-card" data={{ provider: m.provider, account: m.account, braked: m.braked ? 'true' : 'false', login: m.loginDead ? 'dead' : 'ok' }}>
      <CardHead name={name} plan={m.account} chip={m.loginDead ? <span className={`${CHIP} ${CHIP_TONE.bad}`}>{tr('accounts.chip.expired')}</span> : chip} />
      {m.fiveH !== null && <Bar label={tr('accounts.bar.fiveH')} pct={Math.round(m.fiveH)} testId="account-bar-5h" />}
      <Bar label={tr('accounts.bar.week')} pct={m.week === null ? null : Math.round(m.week)} mark={ended ? null : m.elapsedPct ?? weekElapsedPct(m.weekResetsAtMs)} testId="account-bar-week" />
      {board && <BoardExtras board={board} />}
      <div data-testid="metered-caption" className={`mb-2.25 mt-1 min-h-4.25 leading-snug tabular-nums ${ended ? 'text-app-text-secondary' : m.loginDead ? DANGER_TEXT : m.braked && m.unlockedUntil === null ? WARNING_TEXT : 'text-app-text-secondary'}`}>
        {caption}
        {subSay && <span data-testid="metered-subscription-say" className="block text-app-text-secondary">{subSay}</span>}
      </div>
      {board?.api && <ApiCredit credit={board.api} />}
      {!ended && <div className="mt-auto flex items-center gap-1.5">
        {m.unlockedUntil !== null
          ? <button type="button" disabled={busy} data-testid="metered-relock" className={BUTTON} onClick={() => void act({ kind: 'relock', provider: m.provider })}><Lock size={12} aria-hidden="true" />{tr('accounts.cmd.relock')}</button>
          : <button type="button" disabled={busy} data-testid="metered-unlock" className={BUTTON} onClick={() => void act({ kind: 'unlock', provider: m.provider, hours: UNLOCK_HOURS })}><Unlock size={12} aria-hidden="true" />{tr('accounts.cmd.unlock', { n: UNLOCK_HOURS })}</button>}
      </div>}
      {board && <AccessAndSpend board={board} />}
    </CardShell>
  );
}

// ── API credits ending soon ───────────────────────────────────────────────────

/** The plans' API credits in their last 7 days: when each ends, nothing more. They are a reserve, never spent on the work. */
export function ExpiringCredits({ accounts }: { accounts: BoardAccount[] }) {
  const tr = useT();
  const shares = useSharesOnly();
  const locale = useLocale();
  const date = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'it-IT', { day: '2-digit', month: '2-digit' });
  const lines = accounts.map((b) => tr(shares ? 'settingsPage.share.expiring' : 'accounts.expiring.one', {
    name: b.account,
    pct: Math.round((b.api!.left / Math.max(1, b.api!.granted)) * 100),
    left: dollars(b.api!.left, locale),
    date: b.api!.expiresAtMs === null ? '-' : date.format(b.api!.expiresAtMs),
    n: b.api!.daysLeft ?? '-',
  }));
  return (
    <div role="status" data-testid="accounts-expiring" className="mb-2.5 flex items-start gap-2 rounded border border-amber-500/45 bg-amber-500/10 px-2.5 py-1.5 text-compact text-app-text">
      <AlertTriangle size={14} className={`mt-px flex-none ${WARNING_TEXT}`} aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <b className="block font-semibold">{tr('accounts.expiring', { n: accounts.length })}</b>
        {lines.map((l) => <span key={l} className="block tabular-nums text-app-text-secondary">{l}</span>)}
      </span>
    </div>
  );
}

// ── Archived accounts ─────────────────────────────────────────────────────────

/** The accounts taken out of the proxy: their login is kept aside by the hub, and the restore button puts it back in the rotation. */
export function Archived({ accounts, run, clock }: { accounts: ArchivedAccount[]; run: Run; clock: Clock }) {
  const tr = useT();
  const locale = useLocale();
  const [busy, setBusy] = useState<string | null>(null);
  const restore = async (id: string) => { setBusy(id); await run({ kind: 'restore', id }); setBusy(null); };
  return (
    <Section icon={<Archive size={13} aria-hidden="true" />} title={tr('accounts.archived')} count={accounts.length} aside={tr('accounts.archived.say')} testId="accounts-archived" last>
        {accounts.map((a) => {
          const full = hubProse(a.note, locale);
          const other = archivedNoteEmail(a.note, a.label);
          const note = other ? tr('accounts.archived.tokenOf', { email: other }) : full;
          return (
            <div key={a.id} className={COMMAND_ROW} data-testid="archived-row" data-id={a.id}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-baseline gap-2 @max-2xl:flex-col @max-2xl:gap-px">
                  <span className="min-w-0 truncate">{a.label}</span>
                  {a.archivedAtMs !== null && <span className="ml-auto whitespace-nowrap tabular-nums text-app-text-secondary @max-2xl:ml-0">{tr('accounts.archived.at', { when: clock.day(a.archivedAtMs) })}</span>}
                </span>
                {/* The hub's why, one line: the whole of it on hover. */}
                {note && <span className={`${other ? 'break-words' : 'truncate'} text-mini text-app-text-secondary`} title={full ?? undefined} data-testid="archived-note">{note}</span>}
              </span>
              <span className="flex-none" data-testid="archived-restore">
                <Button variant="outline" size="compact" className={COMMAND_NARROW} icon={ArchiveRestore} onClick={busy === null ? () => void restore(a.id) : false}>{tr('accounts.archived.restore')}</Button>
              </span>
            </div>
          );
        })}
    </Section>
  );
}

// ── Reserve API keys ──────────────────────────────────────────────────────────

export function ApiKeys({ keys, run }: { keys: ApiKey[]; run: Run }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const act = async (c: AccountCommand) => { setBusy(true); await run(c); setBusy(false); };
  return (
    <Section icon={<Wallet size={13} aria-hidden="true" />} title={tr('accounts.keys')} count={keys.length} aside={tr('accounts.keysOrder')} testId="api-keys">
        {keys.map((k, i) => {
          const up = keyMove(keys, i, -1);
          const down = keyMove(keys, i, 1);
          return (
            <div key={k.name} className={LIST_ROW} data-testid="api-key-row" data-key={k.name} data-disabled={k.disabled ? 'true' : 'false'}>
              <span className="flex h-5 w-5 flex-none items-center justify-center rounded-xs bg-app-hover text-mini font-semibold tabular-nums text-app-text-secondary">{i + 1}</span>
              <span className="flex min-w-0 flex-1 items-baseline gap-2 @max-2xl:flex-col @max-2xl:gap-px">
                <span className={`min-w-0 truncate ${k.disabled ? 'text-app-text-secondary' : ''}`}>{k.label}</span>
                {k.disabled && <span className="ml-auto whitespace-nowrap text-app-text-secondary @max-2xl:ml-0">{tr('accounts.key.off')}</span>}
              </span>
              <span className="flex flex-none gap-0.5 text-app-text-secondary">
                <button type="button" disabled={busy || !up} data-testid="api-key-up" aria-label={tr('accounts.key.up', { name: k.label })} title={tr('accounts.key.up', { name: k.label })} className="rounded-xs p-0.5 hover:bg-app-hover hover:text-app-text disabled:opacity-30 coarse:p-2" onClick={() => up && void act({ kind: 'key', ...up })}><ArrowUp size={13} aria-hidden="true" /></button>
                <button type="button" disabled={busy || !down} data-testid="api-key-down" aria-label={tr('accounts.key.down', { name: k.label })} title={tr('accounts.key.down', { name: k.label })} className="rounded-xs p-0.5 hover:bg-app-hover hover:text-app-text disabled:opacity-30 coarse:p-2" onClick={() => down && void act({ kind: 'key', ...down })}><ArrowDown size={13} aria-hidden="true" /></button>
              </span>
              <Switch checked={!k.disabled} disabled={busy} label={tr('accounts.key.on', { name: k.label })} testId="api-key-switch" onChange={(on) => void act({ kind: 'key', name: k.name, disabled: !on })} />
            </div>
          );
        })}
    </Section>
  );
}

// ── Rotation and caps: the proxy's rules ─────────────────────────────────────

export function Rules({ settings: s, run }: { settings: ProxySettings; run: Run }) {
  const tr = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const set = async (key: keyof ProxySettings, value: ProxySettings[keyof ProxySettings]) => {
    setBusy(key);
    await run({ kind: 'setting', patch: { [key]: value } });
    setBusy(null);
  };
  const holdLabel = (m: number) => (m === 0 ? tr('accounts.noneF') : m < 60 ? tr('accounts.minutes', { n: m }) : tr('accounts.hours', { n: m / 60 }));
  const strategies = (ROTATION_STRATEGIES as readonly string[]).includes(s.rotationStrategy) ? ROTATION_STRATEGIES : [...ROTATION_STRATEGIES, s.rotationStrategy];
  const pick = (key: keyof ProxySettings, value: string, options: Array<{ value: string; label: string }>, onChange: (v: string) => void) => (
    <Select value={value} options={options} onChange={onChange} ariaLabel={tr(`accounts.rule.${RULE_LABEL[key]}`)} disabled={busy === key} align="right" testId={`accounts-rule-${key}`} className="flex-shrink-0 tabular-nums" />
  );
  return (
    <>
      <Section icon={<ArrowLeftRight size={13} aria-hidden="true" />} title={tr('accounts.rules')} testId="accounts-rules">
        <Rule label={tr('accounts.rule.proxy')}><Switch checked={s.proxyEnabled} disabled={busy === 'proxyEnabled'} label={tr('accounts.rule.proxy')} testId="accounts-rule-proxyEnabled" onChange={(v) => void set('proxyEnabled', v)} /></Rule>
        <Rule label={tr('accounts.rule.autoSwitch')}><Switch checked={s.autoSwitch} disabled={busy === 'autoSwitch'} label={tr('accounts.rule.autoSwitch')} testId="accounts-rule-autoSwitch" onChange={(v) => void set('autoSwitch', v)} /></Rule>
        <Rule label={tr('accounts.rule.strategy')} hint={(ROTATION_STRATEGIES as readonly string[]).includes(s.rotationStrategy) ? tr(`accounts.strategy.${s.rotationStrategy}.hint`) : undefined}>{pick('rotationStrategy', s.rotationStrategy, strategies.map((id) => ({ value: id, label: strategyLabel(id, tr) })), (v) => void set('rotationStrategy', v))}</Rule>
        {s.rotationStrategy === 'round-robin' && <Rule label={tr('accounts.rule.interval')}>{pick('rotationIntervalMin', String(s.rotationIntervalMin), ROTATION_INTERVALS.map((m) => ({ value: String(m), label: holdLabel(m) })), (v) => void set('rotationIntervalMin', Number(v)))}</Rule>}
        {s.rotationStrategy === 'balance' && <Rule label={tr('accounts.rule.parallel')}>{pick('maxConcurrentPerAccount', String(s.maxConcurrentPerAccount), PARALLEL_STEPS.map((n) => ({ value: String(n), label: String(n) })), (v) => void set('maxConcurrentPerAccount', Number(v)))}</Rule>}
        <Rule label={tr('accounts.rule.cap5h')} hint={tr('accounts.rule.cap5h.hint')}><CapField key={`5h:${s.usageCap5h}`} value={s.usageCap5h} label={tr('accounts.rule.cap5h')} testId="accounts-rule-usageCap5h" disabled={busy === 'usageCap5h'} onSave={(v) => void set('usageCap5h', v)} /></Rule>
        <Rule label={tr('accounts.rule.cap7d')} hint={tr('accounts.rule.cap7d.hint')}><CapField key={`7d:${s.usageCap7d}`} value={s.usageCap7d} label={tr('accounts.rule.cap7d')} testId="accounts-rule-usageCap7d" disabled={busy === 'usageCap7d'} onSave={(v) => void set('usageCap7d', v)} /></Rule>
        <Rule label={tr('accounts.rule.hold')}>{pick('usageCapHoldMin', String(s.usageCapHoldMin), [...new Set([...HOLD_STEPS, s.usageCapHoldMin])].sort((a, b) => a - b).map((m) => ({ value: String(m), label: holdLabel(m) })), (v) => void set('usageCapHoldMin', Number(v)))}</Rule>
        <Rule label={tr('accounts.rule.queue')} hint={tr('accounts.rule.queue.hint')}><Switch checked={s.serializeRequests} disabled={busy === 'serializeRequests'} label={tr('accounts.rule.queue')} testId="accounts-rule-serializeRequests" onChange={(v) => void set('serializeRequests', v)} /></Rule>
        {s.serializeRequests && <Rule label={tr('accounts.rule.delay')}>{pick('serializeDelayMs', String(s.serializeDelayMs), [...new Set([...SERIALIZE_DELAYS, s.serializeDelayMs])].sort((a, b) => a - b).map((ms) => ({ value: String(ms), label: ms === 0 ? tr('accounts.noneF') : tr('accounts.ms', { n: ms }) })), (v) => void set('serializeDelayMs', Number(v)))}</Rule>}
        <Rule label={tr('accounts.rule.usdEur')} hint={tr('accounts.rule.usdEur.hint')}><RateField value={s.usdEur} disabled={busy === 'usdEur'} onSave={(v) => void set('usdEur', v)} /></Rule>
      </Section>
      <Section title={tr('accounts.rules.beta')} testId="accounts-rules-beta">
        <Rule label={tr('accounts.rule.sessionMonitor')} hint={tr('accounts.rule.sessionMonitor.hint')}><Switch checked={s.sessionMonitor} disabled={busy === 'sessionMonitor'} label={tr('accounts.rule.sessionMonitor')} testId="accounts-rule-sessionMonitor" onChange={(v) => void set('sessionMonitor', v)} /></Rule>
        <Rule label={tr('accounts.rule.commitTokens')} hint={tr('accounts.rule.commitTokens.hint')}><Switch checked={s.commitTokenUsage} disabled={busy === 'commitTokenUsage'} label={tr('accounts.rule.commitTokens')} testId="accounts-rule-commitTokenUsage" onChange={(v) => void set('commitTokenUsage', v)} /></Rule>
      </Section>
    </>
  );
}

const RULE_LABEL: Partial<Record<keyof ProxySettings, string>> = {
  rotationStrategy: 'strategy', rotationIntervalMin: 'interval', maxConcurrentPerAccount: 'parallel', usageCap5h: 'cap5h', usageCap7d: 'cap7d', usageCapHoldMin: 'hold', serializeDelayMs: 'delay',
};

function Rule({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const page = usePageRows();
  if (page) return <SettingLine label={label} hint={hint && <span data-testid="accounts-rule-hint">{hint}</span>} control={children} />;
  return (
    <div className={LIST_ROW}>
      <span className="min-w-0 flex-1">
        <span className="block">{label}</span>
        {hint && <span className="block text-mini leading-snug text-app-text-secondary" data-testid="accounts-rule-hint">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

/** A global cap, any whole percent from 1 to 99; empty is none. Saved on Enter or when the field is left. */
function CapField({ value, label, testId, disabled, onSave }: { value: number | null; label: string; testId: string; disabled: boolean; onSave: (v: number | null) => void }) {
  const tr = useT();
  // Keyed by the value in force (see the callers): a new reading starts a new field.
  const [text, setText] = useState(value === null ? '' : String(value));
  const parsed = capInput(text);
  const commit = () => {
    if (parsed === 'invalid') { setText(value === null ? '' : String(value)); return; }
    if (parsed !== value) onSave(parsed);
  };
  return (
    <span className="flex flex-none items-center gap-1">
      <input
        data-testid={testId}
        aria-label={label}
        aria-invalid={parsed === 'invalid'}
        inputMode="numeric"
        placeholder={tr('accounts.none')}
        disabled={disabled}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        className={`h-6.5 w-16 rounded-sm border bg-elevated px-2 text-right text-compact tabular-nums text-app-text outline-none focus:border-primary @max-2xl:h-9 ${parsed === 'invalid' ? 'border-red-500' : 'border-app-border-light'}`}
      />
      <span className="text-app-text-secondary">%</span>
    </span>
  );
}

function rateText(v: number, locale: string): string {
  return locale === 'it' ? String(v).replace('.', ',') : String(v);
}

/** The dollar to euro rate, saved on Enter or when the field is left. */
function RateField({ value, disabled, onSave }: { value: number; disabled: boolean; onSave: (v: number) => void }) {
  const tr = useT();
  const locale = useLocale();
  const [text, setText] = useState(rateText(value, locale));
  useEffect(() => { setText(rateText(value, locale)); }, [value, locale]);
  const commit = () => {
    const v = Number(text.replace(',', '.'));
    if (Number.isFinite(v) && v > 0 && v <= 10 && v !== value) onSave(v);
    else setText(rateText(value, locale));
  };
  return (
    <input
      data-testid="accounts-rule-usdEur"
      aria-label={tr('accounts.rule.usdEur')}
      inputMode="decimal"
      disabled={disabled}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
      className="h-6.5 w-16 flex-none rounded-sm border border-app-border-light bg-elevated px-2 text-right text-compact tabular-nums text-app-text outline-none focus:border-primary @max-2xl:h-9"
    />
  );
}

// ── How the brake works ───────────────────────────────────────────────────────

export function Brake({ gates, pace, locale }: { gates: unknown; pace: unknown; locale: string }) {
  const tr = useT();
  const classes = brakeClasses(gates);
  const lines = paceLines(pace);
  if (classes.length === 0 && lines.length === 0) return null;
  const who = (p: string) => (['free', 'claude', 'codex', 'muse'].includes(p) ? tr(`accounts.provider.${p}`) : p);
  const cell = 'border-t border-app-border-subtle px-2.5 py-1.75 align-top leading-snug';
  return (
    <>
      <h2 className={SECTION_TITLE}><Info size={13} aria-hidden="true" />{tr('accounts.brake')}</h2>
      {classes.length > 0 && (
        <table className={`${LIST} w-full border-separate border-spacing-0 text-compact text-app-text-body`} data-testid="accounts-brake">
          <thead>
            <tr className="bg-app-hover text-left text-app-text-secondary">
              <th scope="col" className="px-2.5 py-1.75 font-semibold">{tr('accounts.brake.class')}</th>
              <th scope="col" className="px-2.5 py-1.75 font-semibold">{tr('accounts.brake.order')}</th>
              <th scope="col" className="px-2.5 py-1.75 font-semibold @max-2xl:hidden">{tr('accounts.brake.now')}</th>
            </tr>
          </thead>
          <tbody>
            {classes.map((c) => (
              <tr key={c.id} data-testid="accounts-brake-row" data-class={c.id} data-go={c.go ? 'true' : 'false'}>
                <td className={`${cell} whitespace-nowrap text-app-text`}>
                  <span className={`mr-1.5 inline-block h-1.75 w-1.75 rounded-full align-[1px] ${c.go ? 'bg-emerald-500' : 'bg-amber-500'}`} />{tr(`accounts.class.${c.id}`)}
                </td>
                <td className={cell}>{c.order.map(who).join(' → ')}</td>
                <td className={`${cell} @max-2xl:hidden`}>
                  <span className="text-app-text">{c.go && c.provider ? who(c.provider) : tr('accounts.brake.stopped')}</span>
                  {hubProse(c.reason, locale) && <span className="text-app-text-secondary"> · {hubProse(c.reason, locale)}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ul className="mt-2 flex flex-col gap-0.5 text-compact tabular-nums text-app-text-secondary" data-testid="accounts-pace">
        {lines.map((l) => (
          <li key={l.provider}>{tr('accounts.brake.pace', { provider: who(l.provider), used: Math.round(l.used), elapsed: l.elapsedPct === null ? '-' : Math.round(l.elapsedPct) })}</li>
        ))}
      </ul>
      <p className="mt-2.5 flex items-start gap-1.5 text-compact leading-snug text-app-text-secondary"><Info size={13} className="mt-px flex-none" aria-hidden="true" />{tr('accounts.brake.note')}</p>
      <p className="mt-1 flex items-start gap-1.5 text-compact leading-snug text-app-text-secondary"><CloudOff size={13} className="mt-px flex-none" aria-hidden="true" />{tr('accounts.brake.stale')}</p>
    </>
  );
}
