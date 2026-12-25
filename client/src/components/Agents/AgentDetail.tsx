/**
 * ONE AGENT'S PAGE (AGENTS-02): what it does now, where it answers and what it
 * does on its own; how it is made is on its own tab, never on the same screen.
 */
import { useState } from 'react';
import { Bot } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { saysJobError } from '../../lib/automationList';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { AutomationRows } from '../Automations/AutomationsView';
import { Segmented } from '../Shared/Segmented';
import type { Post } from './AgentConfigPieces';
import { AgentConfigure } from './AgentConfigure';
import { AgentSessions } from './AgentSessions';
import { channelBrand } from './channelBrand';
import { ChannelMark } from './ChannelMark';
import { ChannelRows } from './ChannelsView';
import { CONFIGURE_SECTIONS, type ConfigureSection } from './configureSections';
import type { ActivityTurn } from './useAgentActivity';
import { ActionNotices } from './ActionNotices';
import type { AgentsPageData } from './useAgentsPage';
import { useStoppedLog } from './useStoppedLog';
import type { Registry } from '../../state/agentRegistry';

type Agent = Registry['agents'][number];

function Block({ title, testId, children }: { title: string; testId: string; children: React.ReactNode }) {
  return (
    <section data-testid={testId} className="space-y-2">
      <h2 className="m-0 text-body font-semibold text-app-text">{title}</h2>
      {children}
    </section>
  );
}

function TurnRow({ t }: { t: ActivityTurn }) {
  const tr = useT();
  return (
    <li data-testid="agent-activity-turn" className="rounded border border-app-border-light px-2 py-1 text-mini text-app-text-secondary">
      <span className="flex items-center gap-2">
        <ChannelMark channel={t.channel} />
        <span className="min-w-0 flex-1 truncate text-app-text">{t.title ?? tr('agents.untitledChat')}</span>
        <span className="flex-shrink-0">{channelBrand(t.channel)}</span>
      </span>
      {t.error && <span className={`block break-words ${DANGER_TEXT}`}>{t.error}</span>}
    </li>
  );
}

interface ActivityProps { id: string; name: string; agent: Agent | null; page: AgentsPageData; post: Post; onSection(s: ConfigureSection): void }

function Activity({ id, name, agent, page, post, onSection }: ActivityProps) {
  const tr = useT();
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [openChat, setOpenChat] = useState<string | null>(null);
  const { rows, turns } = page.activity;
  const { rows: stopped } = useStoppedLog({ agent: id, pageSize: 5 });
  const own = turns.filter((t) => t.agent === id);
  const working = own.filter((t) => t.state === 'working');
  const failed = own.filter((t) => t.state === 'failed').slice(0, 10);
  const counts = rows.filter((r) => r.agent === id);
  const group = page.groups.find((g) => g.id === id);
  const chats = page.channels.filter((c) => c.agentId === id);
  const alone = page.items.filter((item) => item.agent === name);
  return (
    <div data-testid="agent-activity" className="space-y-7">
      <ActionNotices page={page} jobError={!saysJobError(alone, openRow)} />
      <Block title={tr('agents.now')} testId="agent-activity-now">
        {working.length === 0 && !group && <p className="m-0 text-compact text-app-text-secondary">{tr('agents.nowNone')}</p>}
        {working.length > 0 && <ul className="m-0 list-none space-y-1 p-0">{working.map((t, i) => <TurnRow key={`${t.created}:${i}`} t={t} />)}</ul>}
        {group && <AgentSessions group={group} />}
      </Block>
      {agent && (
        <Block title={tr('ag.whereAnswers')} testId="agent-activity-channels">
          {chats.length === 0 ? <p className="m-0 text-compact text-app-text-secondary">{tr('ag.noChannels')}</p> : <ChannelRows rows={chats} page={page} post={post} openId={openChat} onOpen={setOpenChat} />}
        </Block>
      )}
      {agent && (
        <Block title={tr('ag.alone')} testId="agent-activity-upcoming">
          {alone.length === 0 ? <p className="m-0 text-compact text-app-text-secondary">{tr('agentConfig.noJobs')}</p> : <AutomationRows items={alone} page={page} openId={openRow} onOpen={setOpenRow} />}
        </Block>
      )}
      <Block title={tr('agents.inError')} testId="agent-activity-errors">
        {failed.length === 0 ? <p className="text-mini text-app-text-muted">{tr('agents.inErrorNone')}</p> : <ul className="space-y-1">{failed.map((t, i) => <TurnRow key={`${t.created}:${i}`} t={t} />)}</ul>}
      </Block>
      <Block title={tr('agents.activity.title')} testId="agent-activity-turns">
        {counts.length === 0 && <p className="text-mini text-app-text-muted">{tr('agents.activity.none')}</p>}
        <ul className="space-y-1">
          {counts.map((r) => (
            <li key={r.channel} data-testid="agent-activity-row" className="flex items-center gap-2 rounded border border-app-border-light px-2 py-1 text-mini text-app-text-secondary">
              <ChannelMark channel={r.channel} />
              <span className="font-semibold text-app-text">{channelBrand(r.channel)}</span>
              <span>{tr('agents.activity.counts', { handled: r.handled, failed: r.failed, quota: r.quota, merged: r.merged })}</span>
            </li>
          ))}
        </ul>
        <p className="text-mini text-app-text-muted">{tr('agents.activity.noCost')}</p>
      </Block>
      <Block title={tr('agentConfig.permissions.stopped.title')} testId="agent-activity-stopped">
        {stopped.length === 0 ? <p className="text-mini text-app-text-muted">{tr('agentConfig.permissions.stopped.none')}</p> : (
          <ul className="space-y-1">
            {stopped.map((s, i) => (
              <li key={`${s.created}:${i}`} data-testid="agent-activity-stopped-row" className="flex min-w-0 flex-wrap items-center gap-1.5 rounded border border-app-border-light px-2 py-1 text-mini text-app-text-secondary">
                <ChannelMark channel={s.channel ?? ''} />
                <span className="min-w-0 flex-1 truncate text-app-text">{s.chatTitle ?? s.chat}</span>
                <span className="w-full basis-full truncate sm:w-auto sm:basis-auto">{tr(`agentConfig.permissions.reason.${s.reason}`) || s.reason}</span>
              </li>
            ))}
          </ul>
        )}
        <button type="button" data-testid="agent-activity-stopped-seeall" onClick={() => onSection('permissions')} className="text-mini text-app-text-secondary hover:text-app-text">{tr('agentConfig.permissions.stopped.seeAll')}</button>
      </Block>
    </div>
  );
}

export function AgentDetail({ name, agent, page, note, post, tab, section, onTab, onSection }: {
  name: string;
  /** Null for an agent known only by its sessions: there is nothing to configure. */
  agent: Agent | null;
  page: AgentsPageData; note: string | null; post: Post;
  tab: 'activity' | 'configure'; section: ConfigureSection;
  onTab: (t: 'activity' | 'configure') => void; onSection: (s: ConfigureSection) => void;
}) {
  const tr = useT();
  const id = agent?.id ?? page.groups.find((g) => g.name === name)?.id ?? name;
  const issues = (page.reg?.issues ?? []).filter((i) => i.agent === id || i.agent === null);
  const allAgents = (page.reg?.agents ?? []).map((a) => ({ id: a.id, name: a.name }));
  return (
    <div data-testid="agent-detail">
      <div className="flex flex-wrap items-center gap-3">
        <Bot size={20} className="flex-none text-app-text-secondary" aria-hidden="true" />
        <div className="min-w-0 flex-1 basis-48">
          <h1 className="m-0 text-headline font-semibold text-app-text">{name}</h1>
          {agent?.job && <p className="m-0 text-compact text-app-text-secondary">{agent.job}</p>}
        </div>
        {agent && (
          <Segmented<'activity' | 'configure'>
            value={tab} ariaLabel={tr('ag.agentView')} testId="agent-detail-tab" onChange={onTab}
            options={[{ value: 'activity', label: tr('agents.tab.activity') }, { value: 'configure', label: tr('agents.tab.configure') }]}
          />
        )}
      </div>
      {issues.length > 0 && (
        <ul data-testid="agent-issues" className="m-0 mt-2 list-none space-y-0.5 p-0">
          {issues.map((i) => <li key={i.text} className={`text-mini ${DANGER_TEXT}`}>{i.text}</li>)}
        </ul>
      )}
      {note && <p data-testid="agent-note" className="m-0 mt-2 text-mini text-app-text-secondary">{note}</p>}
      <div className="mt-6">
        {tab === 'configure' && agent
          ? <AgentConfigure agent={agent} allAgents={allAgents} post={post} section={CONFIGURE_SECTIONS.includes(section) ? section : 'identity'} onSection={onSection} />
          : <Activity id={id} name={name} agent={agent} page={page} post={post} onSection={onSection} />}
      </div>
    </div>
  );
}
