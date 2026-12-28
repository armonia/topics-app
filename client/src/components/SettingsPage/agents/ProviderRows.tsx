/**
 * THE PROVIDERS: closed, a row compares (who, how it is, 5 hours, week, where
 * this pace leads); open, it holds all there is to know and to do about it, in
 * place, with nothing to come back from.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, KeyRound, Layers, Server, Sparkles, SquareTerminal, Terminal } from 'lucide-react';
import { useLocale, useT } from '../../../hooks/useT';
import { providersApi } from '../../../lib/api';
import { DANGER_TEXT, WARNING_TEXT } from '../../../lib/popoverStyles';
import { weekElapsedPct } from '../../../lib/accountQuotas';
import { boardAccountFor } from '../../../lib/accountInsights';
import { quotaLines, type QuotaLine } from '../../../lib/quotaLines';
import { weekForecast } from '../../../lib/weekForecast';
import { modelDisplayLabel } from '../../../lib/modelLabel';
import type { PlanUsage } from '../../../../../shared/provider-hold';
import { ClaudeCard } from '../../Accounts/ClaudeAccountCard';
import { LoginCard } from '../../Accounts/AccountInsights';
import { MeteredCard } from '../../Accounts/AccountSections';
import { AccountReset } from '../../Accounts/ResetCredits';
import { useClock, type Clock } from '../../Accounts/useAccountClock';
import type { useAccountQuotas } from '../../Accounts/useAccountQuotas';
import { providerNameForEndpoint } from '../../../../../shared/direct-endpoints';
import { ProviderDetail } from '../../Settings/ProviderDetail';
import type { CardKind, ProviderCard } from '../../Settings/providersModel';
import type { useProvidersState } from '../../Settings/useProvidersState';
import { ClaudeIcon } from '../../Shared/ClaudeIcon';
import { CodexIcon } from '../../Shared/CodexIcon';
import { contextWindowFor, formatContextWindow } from '../../../../../shared/context-window';
import { buildModelCatalog, signInCommand, type CatalogRow } from '../../Shared/ModelSelector/useModelCatalog';
import { QuotaBar } from '../../Shared/QuotaBar';
import { CLAUDE_INK } from '../../Shared/brandInk';
import { PressArea } from '../../../ui/primitives/Bare';
import { FreeModelsRow } from './FreeModelsRow';
import { COLUMNS, LINE } from './providerGrid';

type Providers = ReturnType<typeof useProvidersState>;
type Accounts = ReturnType<typeof useAccountQuotas>;

const DOT = { ok: 'bg-emerald-500', warn: 'bg-amber-500', bad: 'bg-red-500', quiet: 'bg-app-text-tertiary' } as const;
const STATUS_TONE = { ready: 'ok', loading: 'quiet', error: 'bad', unavailable: 'warn' } as const satisfies Record<ProviderCard['status'], keyof typeof DOT>;

function Mark({ card }: { card: ProviderCard }) {
  const Generic: Record<CardKind, typeof KeyRound> = { subscription: Sparkles, key: KeyRound, program: SquareTerminal, agent: Terminal, endpoint: Server, engine: Layers };
  const Icon = Generic[card.kind];
  return (
    <span className="flex h-8 w-8 flex-none items-center justify-center rounded-lg border border-app-border bg-surface text-app-text">
      {card.name === 'claude-code' || card.name === 'claude' ? <ClaudeIcon size={16} className={CLAUDE_INK} />
        : card.name === 'codex' ? <CodexIcon size={16} />
          : <Icon size={15} aria-hidden="true" />}
    </span>
  );
}

function Pace({ line, now, clock }: { line: QuotaLine; now: number; clock: Clock }) {
  const tr = useT();
  const forecast = weekForecast(line.week.pct, line.week.resetsAtMs, now);
  if (!forecast) return <span />;
  if (forecast.kind === 'lasts') return <span className="text-app-text-secondary">{forecast.leftPct < 1 ? tr('settingsPage.agents.pace.just') : tr('settingsPage.agents.pace.lasts', { n: forecast.leftPct })}</span>;
  if (forecast.kind === 'spent') return <span className={`font-medium ${DANGER_TEXT}`}>{tr('settingsPage.agents.pace.spent')}</span>;
  return <span className={`font-medium ${WARNING_TEXT}`}>{tr('settingsPage.agents.pace.ends', { when: clock.dayTime(forecast.endsAtMs) })}</span>;
}

export function ProviderRows({ providers, accounts, plan, now, onSignIn }: {
  providers: Providers;
  accounts: Accounts;
  plan: PlanUsage | null;
  now: number;
  onSignIn: (command: string) => void;
}) {
  const tr = useT();
  const locale = useLocale();
  const clock = useClock(locale);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (name: string) => setOpen((prev) => { const next = new Set(prev); if (!next.delete(name)) next.add(name); return next; });
  return (
    <div data-testid="settings-providers" className="divide-y divide-app-border rounded-lg border border-app-border bg-surface">
      <div aria-hidden="true" className={`hidden h-8 px-3.5 text-mini text-app-text-secondary ${COLUMNS}`}>
        <span>{tr('settingsPage.agents.col.who')}</span>
        <span className={LINE}>
          <span />
          <span>{tr('settingsPage.agents.col.fiveH')}</span>
          <span>{tr('settingsPage.agents.col.week')}</span>
          <span>{tr('settingsPage.agents.col.pace')}</span>
        </span>
      </div>
      {providers.cards.map((card) => {
        const lines = quotaLines(card.name, { accounts: accounts.proxy?.accounts ?? [], metered: accounts.metered, plan });
        const isOpen = open.has(card.name);
        const panel = `settings-provider-${card.name}`;
        return (
          <div key={card.name} data-testid="settings-provider" data-provider={card.name} data-open={isOpen}>
            <PressArea
              aria-expanded={isOpen} aria-controls={isOpen ? panel : undefined} onClick={() => toggle(card.name)}
              aria-label={tr(isOpen ? 'settingsPage.agents.close' : 'settingsPage.agents.open', { name: card.label })}
              className={`relative block w-full px-3.5 py-2.5 text-left transition-colors hover:bg-app-hover ${COLUMNS}`}
            >
              <span className="flex min-w-0 items-center gap-2.5 pr-6 @3xl:pr-0">
                <Mark card={card} />
                <span className="min-w-0">
                  <span className="block truncate text-prose font-medium text-app-text">{card.label}</span>
                  <span className="block truncate text-compact text-app-text-secondary">{card.host ?? tr(`settingsPage.agents.kind.${card.kind}`)}</span>
                </span>
              </span>
              <span className="mt-2 flex min-w-0 flex-col gap-1.5 @3xl:mt-0">
                {lines.length > 0 ? lines.map((line) => (
                  <span key={line.id} data-testid="settings-quota-line" className={`${LINE} text-compact`}>
                    <Status card={card} line={line} />
                    <span className="order-3 @3xl:order-none"><QuotaBar testId="quota-5h" label={`${card.label}, ${tr('settingsPage.agents.col.fiveH')}`} pct={line.fiveH.pct} title={line.fiveH.resetsAtMs ? tr('settingsPage.agents.reset.fiveH', { time: clock.time(line.fiveH.resetsAtMs) }) : undefined} /></span>
                    <span className="order-4 @3xl:order-none"><QuotaBar testId="quota-week" label={`${card.label}, ${tr('settingsPage.agents.col.week')}`} pct={line.week.pct} mark={weekElapsedPct(line.week.resetsAtMs, now)} title={line.week.resetsAtMs ? tr('settingsPage.agents.reset.week', { when: clock.dayTime(line.week.resetsAtMs) }) : undefined} /></span>
                    <span className="order-2 text-right @3xl:order-none @3xl:text-left"><Pace line={line} now={now} clock={clock} /></span>
                  </span>
                )) : (
                  <span className={`${LINE} text-compact`}>
                    <Status card={card} line={null} />
                    <span className="text-right text-app-text-secondary @3xl:col-span-3 @3xl:text-left">
                      {card.status === 'ready' ? tr(`settingsPage.agents.quota.${card.kind === 'key' || card.kind === 'endpoint' || card.kind === 'engine' ? card.kind : 'unknown'}`) : card.reason ?? ''}
                    </span>
                  </span>
                )}
              </span>
              {isOpen
                ? <ChevronDown size={15} aria-hidden="true" className="absolute right-3.5 top-4.5 text-app-text-muted @3xl:static" />
                : <ChevronRight size={15} aria-hidden="true" className="absolute right-3.5 top-4.5 text-app-text-muted @3xl:static" />}
            </PressArea>
            {isOpen && (
              <div id={panel} role="region" aria-label={card.label} className="@container flex flex-col gap-4 border-t border-app-border bg-app-inset px-3.5 py-3.5">
                <AccountCards provider={card.name} accounts={accounts} />
                <Models provider={card.name} providers={providers} />
                <Detail card={card} providers={providers} onSignIn={onSignIn} />
              </div>
            )}
          </div>
        );
      })}
      <FreeModelsRow />
    </div>
  );
}

function Status({ card, line }: { card: ProviderCard; line: QuotaLine | null }) {
  const tr = useT();
  const broken = card.status !== 'ready';
  const tone = broken || !line ? STATUS_TONE[card.status] : line.tone;
  const word = broken || !line?.name ? tr(`ai.selector.status.${card.status}`) : line.inUse ? tr('settingsPage.agents.account.inUse', { name: line.name }) : line.name;
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-app-text">
      <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${DOT[tone]}`} />
      <span className="truncate" title={word}>{word}</span>
    </span>
  );
}

/** The accounts behind this provider, with all the hub and the proxy know of them; nothing where there is neither. */
function AccountCards({ provider, accounts: a }: { provider: string; accounts: Accounts }) {
  const board = provider === 'claude-code' ? 'claude' : provider;
  const claude = provider === 'claude-code' ? a.proxy?.accounts ?? [] : [];
  const metered = a.metered.filter((m) => m.provider === provider);
  const orphans = a.orphans.filter((b) => b.provider === board);
  if (claude.length + metered.length + orphans.length === 0) return null;
  return (
    <div className="grid gap-2.5 @2xl:grid-cols-2" data-testid="settings-accounts">
      {claude.map((c) => (
        <ClaudeCard key={c.name} account={c} trail={a.trails.get(c.name) ?? null} readAt={a.reads?.at ?? 0} board={boardAccountFor(a.board, 'claude', c.label, c.name)} run={a.run} clock={a.clock} resets={<AccountReset resets={a.resets} provider="claude" name={c.label} also={[c.name]} />} />
      ))}
      {metered.map((m) => <MeteredCard key={m.account} provider={m} board={boardAccountFor(a.board, m.provider, m.account)} run={a.run} clock={a.clock} resets={<AccountReset resets={a.resets} provider={m.provider} name={m.account} />} />)}
      {orphans.map((b) => <LoginCard key={b.account} board={b} resets={<AccountReset resets={a.resets} provider={b.provider} name={b.account} />} />)}
    </div>
  );
}

/** «200k», and the longer window where the model has one. */
function windowWords(row: CatalogRow, tr: ReturnType<typeof useT>): string {
  const win = contextWindowFor(row.model!, row.windows[row.model!]);
  return [win.known ? formatContextWindow(win.tokens) : null, row.longModel ? tr('settingsPage.agents.models.long') : null].filter(Boolean).join(' · ');
}

/** What this provider can run: the selector's own rows, with the window, the description and the day a model retires. */
function Models({ provider, providers }: { provider: string; providers: Providers }) {
  const tr = useT();
  const locale = useLocale();
  const [older, setOlder] = useState(false);
  const groups = useMemo(() => buildModelCatalog(providers.snapshot, 'chat', { provider: null, model: null }, { onlyProvider: provider }), [providers.snapshot, provider]);
  const current = groups.flatMap((g) => g.rows).filter((r) => r.model);
  const past = groups.flatMap((g) => g.older).filter((r) => r.model);
  if (current.length + past.length === 0) return null;
  const date = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'it-IT', { day: 'numeric', month: 'long' });
  const rows = older ? [...current, ...past] : current;
  return (
    <section>
      <h3 className="mb-1.5 text-compact font-semibold text-app-text">{tr('settingsPage.agents.models')}</h3>
      <ul data-testid="settings-models" className="divide-y divide-app-border rounded-lg border border-app-border bg-surface">
        {rows.map((r) => (
          <li key={r.key} className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-1.5 text-compact">
            <span className="font-medium text-app-text">{r.label || modelDisplayLabel(r.model!)}</span>
            {r.description && <span className="min-w-0 text-app-text-secondary">{r.description}</span>}
            {r.retiresAt && <span className={WARNING_TEXT}>{tr('settingsPage.agents.models.retires', { date: date.format(new Date(r.retiresAt)) })}</span>}
            <span className="ml-auto tabular-nums text-app-text-secondary">{windowWords(r, tr)}</span>
          </li>
        ))}
        {past.length > 0 && !older && (
          <li>
            <PressArea onClick={() => setOlder(true)} className={`flex min-h-9 w-full items-center px-3 text-left text-compact text-app-text-secondary hover:text-app-text coarse:min-h-11`}>
              {tr('settingsPage.agents.models.older', { n: past.length })}
            </PressArea>
          </li>
        )}
      </ul>
    </section>
  );
}

function Detail({ card, providers: p, onSignIn }: { card: ProviderCard; providers: Providers; onSignIn: (command: string) => void }) {
  const tr = useT();
  return (
    <section>
      <h3 className="mb-1.5 text-compact font-semibold text-app-text">{tr('settingsPage.agents.setup')}</h3>
      <div className="flex flex-col rounded-lg border border-app-border bg-surface">
        <ProviderDetail
          embedded card={card} entry={p.entries.find((e) => e.name === card.name)} snapshot={p.snapshot}
          agent={p.agents.find((a) => a.id === card.name)} endpoint={p.endpoints.find((e) => providerNameForEndpoint(e) === card.name)}
          settings={p.settings} saving={p.saving} error={p.defaultError ?? p.settingsError} testing={p.testing === card.name} result={p.results[card.name]}
          modelSharedWith={p.modelSharedWith(card.name)} signInCommand={signInCommand(card.name)}
          onBack={() => {}} onSignIn={onSignIn} onSave={p.save}
          onTest={() => { void p.test(card.name); }}
          onSetDefault={() => { void p.setDefault(card.name); }}
          onClearDefault={() => { void p.clearDefault(); }}
          onKeySaved={() => p.refresh(card.name)}
          onAgentsChanged={p.setAgents}
          onRemoveEndpoint={(id) => { void providersApi.deleteEndpoint(id).finally(() => { void p.loadEndpoints(); void p.refresh(); }); }}
        />
      </div>
    </section>
  );
}
