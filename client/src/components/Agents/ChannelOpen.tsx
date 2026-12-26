/**
 * An open channel: reading it comes first, then one line per setting, its name
 * on the left and its control on the right. A rule says in small whether it is
 * the service's own («like Discord») or this channel's.
 */
import { useState, type ReactNode } from 'react';
import { MessageSquareText } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { ChannelRow } from '../../lib/channelRows';
import { setProjectChannels } from '../../lib/projectFamilyApi';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import { SettingRow } from '../../ui/settings/Block';
import { ChannelMessages } from '../Board/ProjectChannelView';
import { Select } from '../Shared/Select';
import { Switch } from '../Shared/Switch';
import { ChatEditor, type ChatPart, type Post } from './AgentConfigPieces';
import { channelBrand } from './channelBrand';
import type { AgentsPageData } from './useAgentsPage';

export function ChannelOpen({ row, name, page, post }: { row: ChannelRow; name: string; page: AgentsPageData; post: Post }) {
  const tr = useT();
  const [reading, setReading] = useState(false);
  const [editing, setEditing] = useState<ChatPart | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const { projects, reload } = page.channelProjects;
  const { rules, baseline, threads, last } = row;
  const parent = channelBrand(row.service);
  const agents = (page.reg?.agents ?? []).map((agent) => ({ value: agent.id, label: agent.name }));
  const follows = rules.followedBy.map((id) => agents.find((agent) => agent.value === id)?.label ?? id);
  const save = (change: object) => { void post('chat', { channel: rules.channel, chat: rules.chat, account: rules.account, ...change }); };
  const from = (like: boolean): ReactNode => <span className="block first-letter:uppercase">{tr(like ? 'agentConfig.tree.inherits' : 'ag.ownRule', { parent })}</span>;
  // One project at a time: the old one lets it go before the new one takes it.
  const place = async (projectId: string) => {
    setFailed(null);
    try {
      const old = projects.find((project) => project.id === row.projectId);
      const next = projects.find((project) => project.id === projectId);
      if (old) await setProjectChannels(old.id, (old.channelChats ?? []).filter((chat) => chat !== row.chat));
      if (next) await setProjectChannels(next.id, [...(next.channelChats ?? []), row.chat]);
    } catch (cause) { setFailed((cause as Error).message); }
    await reload();
  };
  const people = [
    rules.senders.length > 0 && tr('ag.canWrite', { names: rules.senders.join(', ') }),
    rules.denied.length > 0 && tr('ag.excluded', { names: rules.denied.join(', ') }),
  ].filter(Boolean).join(' · ') || tr('agentConfig.tree.noPeople');
  const edit = (part: ChatPart, testId: string) => (
    <Button size="compact" className="coarse:min-h-11" expanded={editing === part} testId={testId} onClick={() => setEditing((now) => (now === part ? null : part))}>{tr('sj.editShort')}</Button>
  );
  return (
    <div data-testid="channel-open" className="px-3 pb-3 pl-10 pt-3 @max-3xl:pl-3">
      <Button icon={MessageSquareText} variant="primary" testId="channel-read" expanded={reading} className="coarse:min-h-11" onClick={() => setReading((v) => !v)}>{tr(reading ? 'ag.hideMessages' : 'ag.read')}</Button>
      {reading && <div className="mt-3"><ChannelMessages chat={row.chat} /></div>}
      {last?.error && <p className={`m-0 mt-3 break-words text-mini ${DANGER_TEXT}`}>{last.error}</p>}
      <div className="mt-4" data-testid="channel-settings">
        <SettingRow label={tr('agentConfig.active')} description={baseline && from(rules.active === baseline.active)} control={<Switch checked={rules.active} label={tr('agentConfig.active')} testId="agent-chat-active" onChange={(active) => save({ active })} />} />
        <SettingRow label={tr('agentConfig.mention')} description={baseline && from(rules.mention === baseline.mention)} control={<Switch checked={rules.mention} label={tr('agentConfig.mention')} testId="agent-chat-mention" onChange={(mention) => save({ mention })} />} />
        <SettingRow
          label={tr('ag.follows')}
          control={(
            <Select
              value={rules.followedBy.length === 1 ? rules.followedBy[0]! : ''} placeholder={follows.join(', ')} options={agents} ariaLabel={tr('ag.follows')} testId="channel-agent" align="right" className="w-48"
              onChange={(agent) => { if (agent) void post('route', { channel: rules.channel, chat: rules.chat, agent }); }}
            />
          )}
        />
        <SettingRow
          label={tr('sj.project')}
          control={<Select value={row.projectId ?? ''} ariaLabel={tr('pl.projectOf', { name })} testId="channel-project" align="right" className="w-48" onChange={(id) => { void place(id); }} options={[{ value: '', label: tr('sj.noProject') }, ...projects.map((project) => ({ value: project.id, label: project.name }))]} />}
        />
        <SettingRow label={tr('ag.people')} description={<span className="block break-words" data-testid="channel-people">{people}</span>} control={edit('people', 'agent-chat-edit')} />
        {editing === 'people' && <ChatEditor c={rules} part="people" post={post} close={() => setEditing(null)} />}
        <SettingRow label={tr('ag.instructions')} description={tr(rules.system.trim() ? 'ag.ownInstructions' : 'ag.noInstructions')} control={edit('system', 'agent-chat-edit-system')} />
        {editing === 'system' && <ChatEditor c={rules} part="system" post={post} close={() => setEditing(null)} />}
        {threads.length > 0 && (
          <SettingRow
            label={tr('ag.threads')} description={<span className="block break-words" data-testid="channel-threads">{threads.map((thread) => thread.label).join(' · ')}</span>}
            control={<span className="text-compact tabular-nums text-app-text-secondary">{threads.length}</span>}
          />
        )}
      </div>
      {failed && <p role="alert" className={`m-0 mt-2 text-mini ${DANGER_TEXT}`}>{failed}</p>}
    </div>
  );
}
