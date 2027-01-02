/**
 * AGENTS: one door. «Now», the automations, the channels, then a page for each
 * agent. The place lives in the address (`agentsNav`), so a link and a reload
 * open the same one.
 */
import { useEffect, useRef, useState } from 'react';
import { Activity, Bot, Copy, Hash, Plus, Repeat, Settings2, type LucideIcon } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import AGENTS_IT from '../../lib/i18n-agents-it';
import AGENTS_EN from '../../lib/i18n-agents-en';
import AGENTS_JOBS_IT from '../../lib/i18n-agents-jobs-it';
import AGENTS_JOBS_EN from '../../lib/i18n-agents-jobs-en';
import AUTOMATIONS_IT from '../../lib/i18n-automations-it';
import AUTOMATIONS_EN from '../../lib/i18n-automations-en';
import { apiFetch } from '../../lib/shell/net';
import { registryIdOf, type AgentSessionState } from '../../lib/agentSessions';
import { STATUS_INK } from '../../lib/statusVisual';
import { RowButton } from '../../ui/primitives/Button';
import { useScrollFade } from '../../ui/primitives/scrollEdges';
import { AutomationsView } from '../Automations/AutomationsView';
import { WithObjectMenu } from '../Shared/WithObjectMenu';
import { useCopyWithToast } from '../Shared/ObjectMenu';
import { AgentDetail } from './AgentDetail';
import { AgentStateGlyph } from './AgentSessions';
import { ChannelsView } from './ChannelsView';
import type { ConfigureSection } from './configureSections';
import { NewAgentForm } from './NewAgentForm';
import { NowView } from './NowView';
import { AGENTS_PLACE_EVENT, agentsRouteToHash, readAgentsRoute, writeAgentsRoute, type AgentsRoute } from './agentsNav';
import { useAgentsNeed } from '../../state/agentsNeed';
import { useOnScreen } from '../../hooks/useOnScreen';
import { useAgentsPage, type AgentsPageData } from './useAgentsPage';

// The strings travel with the chunk, before its first render.
addCatalogue('it', { ...AGENTS_IT, ...AGENTS_JOBS_IT, ...AUTOMATIONS_IT });
addCatalogue('en', { ...AGENTS_EN, ...AGENTS_JOBS_EN, ...AUTOMATIONS_EN });

/** `start` is the place of a tab saved when Automations was a page of its own. */
export function AgentsPane({ start }: { start?: AgentsRoute }) {
  const tr = useT();
  const root = useRef<HTMLDivElement | null>(null);
  const page = useAgentsPage(useOnScreen(root));
  const { reg, registry, groups } = page;
  const [place, setRoute] = useState<AgentsRoute>(() => start ?? readAgentsRoute());
  // An address made from a session names the agent by its folder: the same agent, the same page.
  const route: AgentsRoute = place.view === 'agent' ? { ...place, agentId: registryIdOf(place.agentId, reg?.agents ?? []) } : place;
  const scroller = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (start) return;
    const onPlace = () => setRoute(readAgentsRoute());
    window.addEventListener('hashchange', onPlace);
    window.addEventListener(AGENTS_PLACE_EVENT, onPlace);
    return () => { window.removeEventListener('hashchange', onPlace); window.removeEventListener(AGENTS_PLACE_EVENT, onPlace); };
  }, [start]);
  const [note, setNote] = useState<string | null>(null);
  const go = (next: AgentsRoute) => {
    page.hub.clearRefusal(); page.hub.clearFixRefusal(); page.jobs.clearError(); setNote(null);
    setRoute(next);
    if (!start) writeAgentsRoute(next);
    scroller.current?.scrollTo({ top: 0 });
  };

  const post = async (kind: string, body: object): Promise<boolean> => {
    const r = await apiFetch(`/api/agent-config/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const b = await r.json().catch(() => ({}));
    setNote(r.ok ? tr(`agentConfig.saved.${b.service ?? 'live'}`) : `${tr('agentConfig.error')}: ${b.error ?? r.status}`);
    registry.load();
    return r.ok;
  };

  // An agent with sessions but no setup of its own still has its page.
  const agents = [...(reg?.agents ?? []).map((a) => ({ id: a.id, name: a.name })), ...groups.filter((g) => !reg?.agents.some((a) => a.id === g.id)).map((g) => ({ id: g.id, name: g.name }))];
  const shown = route.view === 'agent' ? agents.find((a) => a.id === route.agentId) : undefined;

  return (
    <div ref={root} data-testid="agents-pane" data-place={route.view} className="under-chrome @container min-h-0 flex-1 bg-surface">
      <div className="flex h-full min-h-0 @max-3xl:flex-col">
        <PlacesNav page={page} agents={agents} route={route} go={go} />
        <div ref={scroller} className="under-chrome-scroll @max-3xl:chat-gutter-none min-h-0 min-w-0 flex-1 overflow-y-auto">
          {/* A reading width, whatever the window: a name and its commands stay together. */}
          <div className="@container mx-auto max-w-5xl px-8 pb-10 pt-6 @max-3xl:px-4 @max-3xl:pt-4">
            {route.view === 'automations' ? <AutomationsView page={page} />
              : route.view === 'channels' ? <ChannelsView page={page} post={post} note={note} />
                : route.view === 'agent' && shown ? (
                  <AgentDetail
                    key={shown.id} name={shown.name} agent={reg?.agents.find((a) => a.id === shown.id) ?? null} page={page} post={post} note={note}
                    tab={route.tab} section={route.tab === 'configure' ? (route.section as ConfigureSection) : 'identity'}
                    onTab={(t) => go(t === 'activity' ? { view: 'agent', agentId: shown.id, tab: 'activity' } : { view: 'agent', agentId: shown.id, tab: 'configure', section: 'identity' })}
                    onSection={(section) => go({ view: 'agent', agentId: shown.id, tab: 'configure', section })}
                  />
                ) : <NowView page={page} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function PlacesNav({ page, agents, route, go }: { page: AgentsPageData; agents: { id: string; name: string }[]; route: AgentsRoute; go(route: AgentsRoute): void }) {
  const tr = useT();
  const [making, setMaking] = useState(false);
  const { attach, style, onScroll } = useScrollFade<HTMLElement>();
  const copy = useCopyWithToast();
  const { items, channels, groups } = page;
  const current = agentsRouteToHash(route.view === 'agent' ? { view: 'agent', agentId: route.agentId, tab: 'activity' } : route);
  const { total: waiting } = useAgentsNeed();
  const place = (to: AgentsRoute, testId: string, Icon: LucideIcon, label: string, tail?: React.ReactNode, menuTarget?: object) => {
    const on = agentsRouteToHash(to) === current;
    return (
      <RowButton
        {...menuTarget} key={agentsRouteToHash(to)} data-testid={testId} aria-current={on ? 'page' : undefined} onClick={() => go(to)}
        className={`flex min-h-8 flex-none items-center gap-2.5 rounded-md px-2.5 text-body @max-3xl:w-auto ${on ? 'bg-app-hover font-semibold text-app-text' : 'text-app-text-secondary hover:text-app-text'}`}
      >
        <Icon size={15} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {tail}
      </RowButton>
    );
  };
  const count = (n: number) => (n > 0 ? <span className="text-mini font-normal tabular-nums text-app-text-muted">{n}</span> : null);
  return (
    <nav ref={attach} style={style} onScroll={onScroll} aria-label={tr('agents.open')} data-testid="agents-places" className="w-56 flex-none scroll-px-8 scroll-pt-(--chat-gutter) overflow-y-auto border-r border-app-border-subtle p-2 pt-[calc(var(--chat-gutter)+0.5rem)] @max-3xl:flex @max-3xl:w-full @max-3xl:gap-1 @max-3xl:overflow-x-auto @max-3xl:border-b @max-3xl:border-r-0">
      {place({ view: 'now' }, 'agents-place-now', Activity, tr('agents.now'), waiting > 0 && <span className={`text-mini font-semibold tabular-nums ${STATUS_INK.wait}`} title={tr('ag.toLook', { n: waiting })}>{waiting}</span>)}
      {place({ view: 'automations' }, 'agents-place-automations', Repeat, tr('automations.open'), count(items.length))}
      {place({ view: 'channels' }, 'agents-place-channels', Hash, tr('ag.channels'), count(channels.length))}
      <p className="m-0 px-2.5 pb-1 pt-4 text-mini text-app-text-muted @max-3xl:hidden">{tr('agents.open')}</p>
      {agents.map((agent) => {
        const group = groups.find((g) => g.id === agent.id);
        const state: AgentSessionState | null = !group ? null : group.waiting > 0 ? 'waiting' : group.working > 0 ? 'working' : group.pending > 0 ? 'pending' : null;
        const activity: AgentsRoute = { view: 'agent', agentId: agent.id, tab: 'activity' };
        return (
          <WithObjectMenu
            key={agent.id} label={agent.name} testId="agents-place-menu"
            items={[
              { id: 'activity', label: tr('agents.tab.activity'), icon: Activity, run: () => go(activity) },
              page.reg?.agents.some((a) => a.id === agent.id) && { id: 'configure', label: tr('agents.tab.configure'), icon: Settings2, run: () => go({ view: 'agent', agentId: agent.id, tab: 'configure', section: 'identity' }) },
              { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(agent.name), separated: true },
              { id: 'copy-id', label: tr('objectMenu.copyId'), icon: Hash, run: () => copy(agent.id) },
            ]}
          >
            {(menuTarget) => place(activity, 'agents-place-agent', Bot, agent.name, state && <AgentStateGlyph state={state} />, menuTarget)}
          </WithObjectMenu>
        );
      })}
      <RowButton data-testid="agent-overview-new" aria-expanded={making} onClick={() => setMaking((v) => !v)} className="flex min-h-8 flex-none items-center gap-2.5 rounded-md px-2.5 text-body text-app-text-secondary hover:text-app-text @max-3xl:w-auto">
        <Plus size={15} aria-hidden="true" /><span className="whitespace-nowrap">{tr('agents.newAgent')}</span>
      </RowButton>
      {making && <div className="mt-1 @max-3xl:w-72 @max-3xl:flex-none"><NewAgentForm onCreated={page.registry.load} onClose={() => setMaking(false)} /></div>}
    </nav>
  );
}
