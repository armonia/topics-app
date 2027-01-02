/**
 * ACCOUNTS AND QUOTAS (hub-smistamento, HUBBR-10 and HUBBR-11).
 *
 * The plans in one place, opened from the row with your name: the Claude
 * accounts of the proxy with their bars and the proxy's commands (use this one,
 * priority, cap, renew the token, on and off, remove), Codex and Muse read-only
 * with the hub's «unlock the brake», the reserve Anthropic keys, the proxy's
 * rotation and caps, and how the brake decides. At the top the decision that
 * is yours: the account in use past 80% of a window, with the switch to the
 * next ready account and the stop of the background work. Under the plans the
 * one command that holds for everybody: stop the background work for a few hours.
 *
 * The truth stays in the hub and in the proxy: every write goes there and the
 * view shows what it reads back, never what it hoped to write. With the hub
 * silent the bars keep their last reading under a band that says since when;
 * with the proxy silent the Claude half says so instead of an empty list.
 * Loaded as its own chunk, only where the hub is part of the installation.
 */
import { AlertTriangle, CloudOff, CreditCard, KeyRound } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { refreshHubLive } from '../../state/hubLive';
import { openHome } from '../../lib/openHome';
import { DataFreshness } from '../Shared/DataFreshness';
import { NotRead } from '../Shared/NotRead';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { accountCount } from '../../lib/accountQuotas';
import { boardAccountFor } from '../../lib/accountInsights';
import { SECTION_TITLE } from './accountCardParts';
import { ApiKeys, Archived, Band, Brake, Decide, ExpiringCredits, HoldRow, LIST, MeteredCard, Rules } from './AccountSections';
import { strategyLabel } from './strategyLabel';
import { useAccountQuotas } from './useAccountQuotas';
import { ClaudeCard } from './ClaudeAccountCard';
import { AccountReset, NextResetExpiry } from './ResetCredits';
import { LoginCard, ProxyHealthLine } from './AccountInsights';
import { FreeUsageNote } from '../Shared/FreeUsage/FreeUsageNote';

export function AccountQuotasPane() {
  const tr = useT();
  const locale = useLocale();
  const {
    present, clock, hub, reads, failing, reread, failure, proxy, settings, metered, trails, health, board, archived, expiring,
    orphans, hold, decision, run, resets,
  } = useAccountQuotas();

  if (!present) return null;
  const at = reads?.at ?? null;
  const firstRead = reads === null && !failing;
  const strategy = settings ? strategyLabel(settings.rotationStrategy, tr) : null;

  return (
    <div className="under-chrome under-chrome-scroll @container min-h-0 flex-1 overflow-auto bg-app-bg" data-testid="accounts-pane">
      <div className="mx-auto max-w-190 px-4 pb-4 pt-3 @max-2xl:px-3 @max-2xl:pb-5">
        <header className="mb-3 flex items-center gap-2.5">
          <h1 className="m-0 text-title font-semibold text-app-text-heading @max-2xl:hidden">{tr('accounts.open')}</h1>
          <span className="flex-1" />
          <DataFreshness testId="accounts-updated" className="@max-2xl:text-compact" at={hub.answering && !failing ? at : hub.seenAt ?? at} stale={!firstRead && (!hub.answering || failing)} />
        </header>

        <ProxyHealthLine health={health} />

        {!hub.answering && (
          <Band testId="accounts-hub-down" icon={<CloudOff size={14} />} onRetry={async () => { await Promise.all([refreshHubLive(), reread()]); }}>
            {hub.seenAt === null ? tr('accounts.hubDownNever') : tr('accounts.hubDown', { time: clock.time(hub.seenAt) })}
          </Band>
        )}
        {failure && <div role="alert" data-testid="accounts-failure" className={`mb-2.5 rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-compact ${DANGER_TEXT}`}>{failure}</div>}

        {proxy?.allExhausted && (
          <div role="alert" data-testid="accounts-all-exhausted" className={`mb-2.5 flex items-start gap-2 rounded border border-red-500/35 bg-red-500/10 px-2.5 py-1.5 text-compact ${DANGER_TEXT}`}>
            <AlertTriangle size={14} className="mt-px flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <b className="block font-semibold">{tr('accounts.allExhausted')}</b>
              <span className="tabular-nums">{tr('accounts.allExhausted.first', { when: proxy.earliestReset ?? tr('accounts.allExhausted.unknown') })}</span>
            </span>
          </div>
        )}
        {expiring.length > 0 && <ExpiringCredits accounts={expiring} />}
        <NextResetExpiry list={resets.list} now={resets.at} />
        {decision && <Decide decision={decision} held={hold !== null} canHold={hub.gates !== undefined} run={run} clock={clock} />}

        <h2 className={SECTION_TITLE}>
          <CreditCard size={13} aria-hidden="true" />{tr('accounts.subs')}
          <span className="font-normal tabular-nums" data-testid="accounts-count">{accountCount(reads?.profiles, hub.pace)}</span>
          {strategy && <span className="ml-auto font-normal @max-2xl:ml-0 @max-2xl:w-full">{tr('accounts.subsOrder', { strategy })}</span>}
        </h2>
        {!proxy && (firstRead || failing) && (
          <div data-testid={failing ? 'accounts-proxy-down' : 'accounts-reading'} className={`mb-2 ${LIST}`}>
            <NotRead source={{ state: failing ? 'failed' : 'reading', reread }} body={tr('accounts.proxyDown')} />
          </div>
        )}
        <div className="grid grid-cols-2 gap-2 @max-2xl:grid-cols-1" data-testid="accounts-grid">
          {proxy?.accounts.map((a) => (
            <ClaudeCard key={a.name} account={a} trail={trails.get(a.name) ?? null} readAt={reads?.at ?? 0} board={boardAccountFor(board, 'claude', a.label, a.name)} run={run} clock={clock} resets={<AccountReset resets={resets} provider="claude" name={a.label} also={[a.name]} />} />
          ))}
          {metered.map((m) => <MeteredCard key={`${m.provider}:${m.account}`} provider={m} board={boardAccountFor(board, m.provider, m.account)} run={run} clock={clock} resets={<AccountReset resets={resets} provider={m.provider} name={m.account} />} />)}
          {orphans.map((b) => <LoginCard key={`${b.provider}:${b.account}`} board={b} resets={<AccountReset resets={resets} provider={b.provider} name={b.account} />} />)}
        </div>

        <FreeUsageNote variant="pane" />

        {archived.length > 0 && <Archived accounts={archived} run={run} clock={clock} />}

        {hub.gates !== undefined && <HoldRow until={hold} run={run} clock={clock} />}

        {proxy && proxy.keys.length > 0 && <ApiKeys keys={proxy.keys} run={run} />}
        {settings && <Rules settings={settings} run={run} />}
        <Brake gates={hub.gates} pace={hub.pace} locale={locale} />

        <p className="mt-3 flex flex-wrap items-center gap-1.5 text-compact text-app-text-secondary">
          <KeyRound size={13} aria-hidden="true" />{tr('accounts.providersLink')}
          <button type="button" data-testid="accounts-providers-link" className="text-primary underline-offset-2 hover:underline" onClick={() => openHome('providers')}>
            {tr('accounts.providersOpen')}
          </button>
        </p>
      </div>
    </div>
  );
}
