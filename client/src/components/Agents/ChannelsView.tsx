/**
 * CHANNELS: the chats outside Topics where an agent answers, by project. A row
 * opens on its rules (its own or the channel's), its threads, its project and
 * the messages received.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, Folder, MessageSquareText } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { groupChannels, type ChannelRow } from '../../lib/channelRows';
import { setProjectChannels } from '../../lib/projectFamilyApi';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { STATUS_INK } from '../../lib/statusVisual';
import { Button, RowButton } from '../../ui/primitives/Button';
import { BOX } from '../Automations/automationsUi';
import { ProjectLinksPanel } from '../Automations/ProjectLinksPanel';
import { ChannelMessages } from '../Board/ProjectChannelView';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { Select } from '../Shared/Select';
import type { Post } from './AgentConfigPieces';
import { channelBrand } from './channelBrand';
import { ChannelMark } from './ChannelMark';
import { ChatLeaf } from './ChannelTree';
import type { AgentsPageData } from './useAgentsPage';
import { useAgo } from './useAgo';

interface RowsProps { rows: ChannelRow[]; page: AgentsPageData; post: Post; openId: string | null; onOpen(id: string | null): void }

export function ChannelRows({ rows, page, post, openId, onOpen }: RowsProps) {
  return (
    <ul className={`m-0 list-none p-0 ${BOX}`} data-testid="channels-table">
      {rows.map((row) => <Row key={row.chat} row={row} page={page} post={post} open={openId === row.chat} onToggle={() => onOpen(openId === row.chat ? null : row.chat)} />)}
    </ul>
  );
}

function Row({ row, page, post, open, onToggle }: { row: ChannelRow; page: AgentsPageData; post: Post; open: boolean; onToggle(): void }) {
  const tr = useT();
  const ago = useAgo();
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const { projects, reload } = page.channelProjects;
  const name = row.name ?? tr('ag.privateChat');
  const { last } = row;
  const state = last?.state === 'working'
    ? <span className={`inline-flex items-center gap-1.5 ${STATUS_INK.working}`}><SparkLoader size={10} activity="think" />{tr('ag.answering')}</span>
    : last?.state === 'failed' ? <span className={DANGER_TEXT}>{tr('agents.error')}</span>
      : !row.rules.active ? <span className={WARNING_TEXT}>{tr('ag.channelOff')}</span> : null;
  // One project at a time: the old one lets it go before the new one takes it.
  const place = async (projectId: string) => {
    setFailed(null);
    try {
      const from = projects.find((p) => p.id === row.projectId);
      const to = projects.find((p) => p.id === projectId);
      if (from) await setProjectChannels(from.id, (from.channelChats ?? []).filter((chat) => chat !== row.chat));
      if (to) await setProjectChannels(to.id, [...(to.channelChats ?? []), row.chat]);
    } catch (cause) { setFailed((cause as Error).message); }
    await reload();
  };
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li data-testid="channel-row" data-chat={row.chat} data-open={open} className="border-b border-app-border-subtle last:border-b-0">
      <RowButton
        aria-expanded={open} onClick={onToggle}
        className="grid min-h-13 grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_64px_110px_auto] items-center gap-x-3 px-3 py-2 text-compact @max-3xl:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
      >
        <ChannelMark channel={row.service} className="h-4 w-4 text-app-text-secondary" />
        <span className="min-w-0">
          <span className="block truncate font-medium text-app-text">{name}</span>
          <span className="block truncate text-mini text-app-text-secondary">{[row.place ?? channelBrand(row.service), row.agent].join(' · ')}</span>
          {state && <span className="hidden text-mini @max-3xl:block" aria-hidden="true">{state}</span>}
        </span>
        <span className="truncate text-mini text-app-text-secondary @max-3xl:hidden">{last?.text ? `${last.sender ? `${last.sender}: ` : ''}${last.text}` : ''}</span>
        <span className="text-right text-mini tabular-nums text-app-text-secondary">{last ? ago(last.created) : ''}</span>
        <span className="truncate text-mini @max-3xl:sr-only" data-testid="channel-state">{state}</span>
        <Chevron size={14} className="text-app-text-muted" aria-hidden="true" />
      </RowButton>
      {open && (
        <div className="flex flex-col gap-4 px-3 pb-3 pl-10 pt-3 @max-3xl:pl-3" data-testid="channel-open">
          <ul className="m-0 list-none p-0">
            <ChatLeaf
              node={{ chat: row.rules, label: name, threads: row.threads }} channel={row.service} parentLabel={channelBrand(row.service)} baseline={row.baseline}
              alone selected onSelect={onToggle} post={post} allAgents={(page.reg?.agents ?? []).map((a) => ({ id: a.id, name: a.name }))}
            />
          </ul>
          {last?.error && <p className={`m-0 break-words text-mini ${DANGER_TEXT}`}>{last.error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-mini text-app-text-secondary">{tr('sj.project')}</span>
            <Select value={row.projectId ?? ''} ariaLabel={tr('pl.projectOf', { name })} testId="channel-project" className="w-48" onChange={(id) => { void place(id); }} options={[{ value: '', label: tr('sj.noProject') }, ...projects.map((p) => ({ value: p.id, label: p.name }))]} />
            <Button icon={MessageSquareText} variant="outline" testId="channel-read" expanded={reading} className="coarse:min-h-11" onClick={() => setReading((v) => !v)}>{tr(reading ? 'ag.hideMessages' : 'ag.read')}</Button>
          </div>
          {failed && <p role="alert" className={`m-0 text-mini ${DANGER_TEXT}`}>{failed}</p>}
          {reading && <ChannelMessages chat={row.chat} />}
        </div>
      )}
    </li>
  );
}

export function ChannelsView({ page, post }: { page: AgentsPageData; post: Post }) {
  const tr = useT();
  const [openId, setOpenId] = useState<string | null>(null);
  const { channels, channelsDown: down, channelProjects } = page;
  return (
    <div data-testid="channels-view">
      <h1 className="m-0 text-headline font-semibold text-app-text">{tr('ag.channels')}</h1>
      {down && <p role="status" data-testid="channels-down" className={`m-0 mt-2 text-compact ${WARNING_TEXT}`}>{tr('ag.channelsDown', { why: down })}</p>}
      {channels.length === 0
        ? <p className="mt-4 max-w-prose text-compact text-app-text-secondary" data-testid="channels-empty">{tr('ag.noChannels')}</p>
        : <div className="mt-3"><ProjectLinksPanel query="" kind="channel" onLinked={() => { void channelProjects.reload(); void page.jobs.reload(); }} /></div>}
      {groupChannels(channels).map((group) => (
        <section key={group.id} data-testid="channels-group" className="mt-5">
          <h2 className="m-0 mb-2 flex items-center gap-2 text-body font-semibold text-app-text">
            {group.id && <Folder size={15} className="text-app-text-secondary" aria-hidden="true" />}
            {group.name ?? tr('ag.group.none')}<span className="font-normal tabular-nums text-app-text-muted">{group.rows.length}</span>
          </h2>
          <ChannelRows rows={group.rows} page={page} post={post} openId={openId} onOpen={setOpenId} />
        </section>
      ))}
    </div>
  );
}
