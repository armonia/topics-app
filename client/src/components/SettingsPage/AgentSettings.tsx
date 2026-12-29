/**
 * Models and accounts: who works, from where a chat starts, how much a project can use and
 * what happens when the quota ends, on one page. The hub and the proxy add what
 * only they know (accounts, pace, brake); without them each section says what is
 * true of the installation it is on, and nothing is missing or empty.
 */
import { useState } from 'react';
import { Bot, KeyRound, Server, SquareTerminal } from 'lucide-react';
import { DEFAULT_AGENT_RUNTIME } from '../../../../shared/types';
import { useLocale, useT } from '../../hooks/useT';
import { useAppSettingsPatch } from '../../hooks/useAppSettingsPatch';
import { usePlanUsage } from '../../state/planUsage';
import { refreshHubLive } from '../../state/hubLive';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import { EmptyState } from '../../ui/primitives/EmptyState';
import { SettingGroup } from '../../ui/settings/SettingList';
import { ApiKeys, Archived, Band, Brake, Decide, ExpiringCredits, HoldRow, Rules } from '../Accounts/AccountSections';
import { ProxyHealthLine } from '../Accounts/AccountInsights';
import { useAccountQuotas } from '../Accounts/useAccountQuotas';
import { NextResetExpiry } from '../Accounts/ResetCredits';
import { AddProviderForm, type AddWhat } from '../Settings/AIProvidersSection';
import { AgentRuntimeChoice } from '../Settings/AgentRuntimeChoice';
import { KeepAwakeChoice } from '../Settings/KeepAwakeChoice';
import { MediaCleanupChoice } from '../Settings/MediaCleanupChoice';
import { ReadableViewChoice } from '../Settings/ReadableViewChoice';
import { SessionDefaultsSection } from '../Settings/SessionDefaultsSection';
import { TurnCheckpointsChoice } from '../Settings/TurnCheckpointsChoice';
import { UpdateRelaunchChoice } from '../Settings/UpdateRelaunchChoice';
import { useProvidersState } from '../Settings/useProvidersState';
import { Select } from '../Shared/Select';
import { Stepper } from '../Shared/Stepper';
import { PreferenceRow } from '../Sidebar/PreferenceRow';
import { TopSessionsSection } from '../Sidebar/TopSessionsSection';
import { AccountAndComputer } from './agents/AccountAndComputer';
import { ProjectLimits } from './agents/ProjectLimits';
import { ProviderRows } from './agents/ProviderRows';
import { WorkCopies } from './agents/WorkCopies';
import { SettingSpot } from './SettingSpot';
import { useNow } from './useNow';
import { PressArea } from '../../ui/primitives/Bare';

const COMMAND_MINUTES = [10, 30, 60, 120, 0] as const;
/** What the server does when nobody chose (`DEFAULT_COMMAND_MAX_MINUTES`). */
const COMMAND_DEFAULT = 10;
const CAPS = [
  { id: 'child', field: 'subagentChildCap', initial: 4 },
  { id: 'chain', field: 'subagentChainCap', initial: 10 },
  { id: 'parent', field: 'subagentParentCap', initial: 12 },
] as const;

const JUMPS = ['providers', 'chats', 'limits', 'consumption', 'finished', 'worktrees', 'computer'] as const;

export function AgentSettings() {
  const tr = useT();
  const locale = useLocale();
  const now = useNow();
  const providers = useProvidersState();
  const accounts = useAccountQuotas();
  const plan = usePlanUsage();
  const [adding, setAdding] = useState<AddWhat | null>(null);
  const empty = providers.snapshot !== null && providers.cards.length === 0;
  const signIn = (command: string) => window.dispatchEvent(new CustomEvent('topics:open-terminal-with-command', { detail: { command } }));
  const jump = (id: string) => {
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(`settings-part-${id}`)?.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
  };
  return (
    <>
      <nav aria-label={tr('settingsPage.agents.jump')} className="sticky top-0 z-20 -mx-2 -mb-2 flex gap-1 overflow-x-auto border-b border-app-border bg-surface px-2 py-1.5">
        {JUMPS.map((id) => (
          <PressArea key={id} onClick={() => jump(id)} className={`h-7 flex-none rounded-md px-2.5 text-compact text-app-text-secondary transition-colors hover:bg-app-hover hover:text-app-text coarse:h-11`}>
            {tr(`settingsPage.agents.jump.${id}`)}
          </PressArea>
        ))}
      </nav>

      {accounts.present && accounts.decision && <div><Decide decision={accounts.decision} held={accounts.hold !== null} canHold={accounts.hub.gates !== undefined} run={accounts.run} clock={accounts.clock} /></div>}
      {accounts.failure && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{accounts.failure}</p>}

      <Part id="providers">
        <SettingSpot id="providers">
          <SettingGroup title={tr('settingsPage.item.providers')} description={tr(empty ? 'settingsPage.agents.providers.emptyHint' : 'settingsPage.agents.providers.hint')} plain>
            {accounts.present && !accounts.hub.answering && accounts.hub.seenAt !== null && (
              <Band testId="settings-hub-down" icon={null} onRetry={async () => { await Promise.all([refreshHubLive(), accounts.reread()]); }}>
                {tr('accounts.hubDown', { time: accounts.clock.time(accounts.hub.seenAt) })}
              </Band>
            )}
            {accounts.present && <ProxyHealthLine health={accounts.health} />}
            {accounts.present && <NextResetExpiry list={accounts.resets.list} now={accounts.resets.at} />}
            {accounts.expiring.length > 0 && <ExpiringCredits accounts={accounts.expiring} />}
            {empty
              ? <EmptyState icon={Bot} title={tr('settingsPage.agents.empty')}>{tr('settingsPage.agents.empty.hint')}</EmptyState>
              : <ProviderRows providers={providers} accounts={accounts} plan={plan} now={now} onSignIn={signIn} />}
            <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label={tr('settingsPage.agents.add')}>
              {([['key', KeyRound], ['endpoint', Server], ['program', SquareTerminal]] as const).map(([what, Icon]) => (
                <Button key={what} size="sm" className="coarse:h-11" icon={Icon} expanded={adding === what} onClick={() => setAdding(adding === what ? null : what)}>{tr(`settingsPage.agents.add.${what}`)}</Button>
              ))}
            </div>
            {adding && (
              <div data-testid="settings-add-provider" className="mt-3 rounded-lg border border-app-border bg-surface px-3.5 py-3">
                <AddProviderForm what={adding} state={providers} onDone={() => setAdding(null)} />
              </div>
            )}
          </SettingGroup>
        </SettingSpot>
      </Part>

      <Part id="chats">
        <SettingGroup title={tr('settingsPage.agents.newChats')} description={tr('settingsPage.agents.newChats.hint')}><SessionDefaultsSection /></SettingGroup>
        <SettingGroup title={tr('settingsPage.agents.atWork')} description={tr('settingsPage.agents.atWork.hint')}>
          {providers.settings && (
            <>
              <AgentRuntimeChoice
                settings={providers.settings} saving={providers.saving} onSave={providers.save}
                registered={providers.entries.some((p) => p.name === (providers.settings?.agentRuntime ?? DEFAULT_AGENT_RUNTIME))}
              />
              <TurnCheckpointsChoice settings={providers.settings} saving={providers.saving} onSave={providers.save} />
              <KeepAwakeChoice settings={providers.settings} saving={providers.saving} onSave={providers.save} />
            </>
          )}
          <CommandLimitRow />
          <UpdateRelaunchChoice />
          <ReadableViewChoice />
          <MediaCleanupChoice />
        </SettingGroup>
      </Part>

      <Part id="limits">
        <ProjectLimits />
        <HelperCaps />
      </Part>

      <Part id="consumption">
        <SettingSpot id="consumption">
          <SettingGroup title={tr('settingsPage.item.consumption')}>
            <div className="px-3 py-2.5 text-compact"><TopSessionsSection emptyText={tr('settingsPage.agents.consumption.empty')} /></div>
            <PressArea
              data-testid="settings-open-dashboard" onClick={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'dashboard' } }))}
              className={`flex min-h-11 w-full items-center px-3.5 text-left text-prose text-app-text hover:bg-app-hover`}
            >
              {tr('settingsPage.agents.consumption.pane')}
            </PressArea>
          </SettingGroup>
        </SettingSpot>
      </Part>

      <Part id="finished">
        {accounts.present ? (
          <>
            {accounts.hub.gates !== undefined && (
              <SettingSpot id="background"><SettingGroup title={tr('settingsPage.item.rotation')} description={tr('settingsPage.agents.finished.hint')} plain><HoldRow until={accounts.hold} run={accounts.run} clock={accounts.clock} /></SettingGroup></SettingSpot>
            )}
            {accounts.settings && <SettingSpot id="rotation" className="flex flex-col gap-7"><Rules settings={accounts.settings} run={accounts.run} /></SettingSpot>}
            {accounts.proxy && accounts.proxy.keys.length > 0 && <SettingSpot id="reserveKeys"><ApiKeys keys={accounts.proxy.keys} run={accounts.run} /></SettingSpot>}
            <SettingSpot id="brake"><Brake gates={accounts.hub.gates} pace={accounts.hub.pace} locale={locale} /></SettingSpot>
            {accounts.archived.length > 0 && <SettingSpot id="archivedAccounts"><Archived accounts={accounts.archived} run={accounts.run} clock={accounts.clock} /></SettingSpot>}
          </>
        ) : (
          <SettingSpot id="rotation">
            <SettingGroup title={tr('settingsPage.item.rotation')}><p data-testid="settings-finished-alone" className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('settingsPage.agents.finished.alone')}</p></SettingGroup>
          </SettingSpot>
        )}
      </Part>

      <Part id="worktrees">
        <SettingSpot id="worktrees"><SettingGroup title={tr('settingsPage.item.worktrees')} description={tr('settingsPage.agents.worktrees.hint')}><WorkCopies /></SettingGroup></SettingSpot>
      </Part>

      <Part id="computer">
        <AccountAndComputer />
      </Part>
    </>
  );
}

function Part({ id, children }: { id: (typeof JUMPS)[number]; children: React.ReactNode }) {
  return <div id={`settings-part-${id}`} className="flex scroll-mt-14 flex-col gap-7">{children}</div>;
}

function CommandLimitRow() {
  const tr = useT();
  const { settings, error, patch } = useAppSettingsPatch();
  const value = settings?.commandMaxMinutes ?? COMMAND_DEFAULT;
  // A number written by hand elsewhere stays visible as itself.
  const steps = (COMMAND_MINUTES as readonly number[]).includes(value) ? [...COMMAND_MINUTES] : [value, ...COMMAND_MINUTES];
  return (
    <PreferenceRow setting="commandLimit" label={tr('settingsPage.item.commandLimit')} hint={error ? tr('settingsPage.saveFailed') : tr('settingsPage.agents.commandLimit.hint')}>
      <Select
        value={String(value)} disabled={!settings} ariaLabel={tr('settingsPage.item.commandLimit')} testId="settings-command-limit" align="right"
        onChange={(v) => { void patch({ commandMaxMinutes: Number(v) === COMMAND_DEFAULT ? null : Number(v) }); }}
        options={steps.map((n) => ({ value: String(n), label: n === 0 ? tr('settingsPage.never') : tr('settingsPage.minutes', { n }) }))}
      />
    </PreferenceRow>
  );
}

/** The ceilings of the helpers, always in percent of the week: one written in money is read as «not chosen here». */
function HelperCaps() {
  const tr = useT();
  const { settings, patch } = useAppSettingsPatch();
  const money = settings?.subagentCapUnit === 'currency';
  return (
    <SettingSpot id="subagentCaps">
      <SettingGroup title={tr('settingsPage.item.subagentCaps')} description={tr('settingsPage.agents.caps.hint')}>
        {CAPS.map(({ id, field, initial }) => (
          <PreferenceRow key={id} label={tr(`settingsPage.agents.caps.${id}`)} hint={tr(`settingsPage.agents.caps.${id}Hint`)}>
            <Stepper
              value={money ? initial : settings?.[field] ?? initial} min={0} max={50} step={2} ariaLabel={tr(`settingsPage.agents.caps.${id}`)} testId={`settings-cap-${id}`}
              format={(n) => (n === 0 ? tr('settingsPage.agents.caps.off') : `${n}%`)}
              // Leaving money behind takes the three numbers with it: a 15 that meant 15 dollars is not 15 percent.
              onChange={(n) => { void patch(money ? { subagentCapUnit: null, subagentChildCap: null, subagentChainCap: null, subagentParentCap: null, [field]: n } : { [field]: n }); }}
            />
          </PreferenceRow>
        ))}
      </SettingGroup>
    </SettingSpot>
  );
}
