/**
 * CHANNELS: the chats outside Topics where an agent answers, by project. A row
 * opens on its rules (its own or the channel's), its threads, its project and
 * the messages received.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, Folder } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { groupChannels, type ChannelRow } from '../../lib/channelRows';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { STATUS_INK } from '../../lib/statusVisual';
import { Button, RowButton } from '../../ui/primitives/Button';
import { BOX } from '../Automations/automationsUi';
import { ProjectLinksPanel } from '../Automations/ProjectLinksPanel';
import { useProjectLinks } from '../Automations/useProjectLinks';
import { SparkLoader } from '../Layout/StreamingIndicator';
import type { Post } from './AgentConfigPieces';
import { channelBrand } from './channelBrand';
import { ChannelMark } from './ChannelMark';
import { ChannelOpen } from './ChannelOpen';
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
  const name = row.name ?? tr('ag.privateChat');
  const { last } = row;
  const state = last?.state === 'working'
    ? <span className={`inline-flex items-center gap-1.5 ${STATUS_INK.working}`}><SparkLoader size={10} activity="think" />{tr('ag.answering')}</span>
    : last?.state === 'failed' ? <span className={DANGER_TEXT}>{tr('agents.error')}</span>
      : !row.rules.active ? <span className={WARNING_TEXT}>{tr('ag.channelOff')}</span> : null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li data-testid="channel-row" data-chat={row.chat} data-open={open} className="border-b border-app-border-subtle last:border-b-0">
      <RowButton
        aria-expanded={open} onClick={onToggle}
        className={`${open ? 'bg-app-hover' : ''} grid min-h-13 grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_64px_110px_auto] items-center gap-x-3 px-3 py-2 text-compact @max-3xl:grid-cols-[auto_minmax(0,1fr)_auto_auto]`}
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
      {open && <ChannelOpen row={row} name={name} page={page} post={post} />}
    </li>
  );
}

/** `note`: how the last choice went, in words. */
export function ChannelsView({ page, post, note }: { page: AgentsPageData; post: Post; note: string | null }) {
  const tr = useT();
  const [openId, setOpenId] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const { channels, channelsDown: down, channelProjects } = page;
  const links = useProjectLinks('channel');
  const groups = groupChannels(channels);
  const pickInGroup = links.byHand && groups.some((group) => !group.id);
  const linked = () => { void channelProjects.reload(); void page.jobs.reload(); };
  return (
    <div data-testid="channels-view">
      <h1 className="m-0 text-headline font-semibold text-app-text">{tr('ag.channels')}</h1>
      {note && <p role="status" data-testid="agent-note" className="m-0 mt-2 text-compact text-app-text-secondary">{note}</p>}
      {down && <p role="status" data-testid="channels-down" className={`m-0 mt-2 text-compact ${WARNING_TEXT}`}>{tr('ag.channelsDown', { why: down })}</p>}
      {channels.length === 0
        ? <p className="mt-4 max-w-prose text-compact text-app-text-secondary" data-testid="channels-empty">{tr('ag.noChannels')}</p>
        : !pickInGroup && <div className="mt-3"><ProjectLinksPanel links={links} query="" onLinked={linked} /></div>}
      {groups.map((group) => (
        <section key={group.id} data-testid="channels-group" className="mt-5">
          <h2 className="m-0 mb-2 flex items-center gap-2 text-body font-semibold text-app-text">
            {group.id && <Folder size={15} className="text-app-text-secondary" aria-hidden="true" />}
            {group.name ?? tr('ag.group.none')}<span className="font-normal tabular-nums text-app-text-muted">{group.rows.length}</span>
            {pickInGroup && !group.id && <Button size="compact" className="ml-auto coarse:min-h-11" expanded={picking} testId="pl-open" onClick={() => setPicking((v) => !v)}>{tr(picking ? 'pl.close' : 'pl.choose')}</Button>}
          </h2>
          {pickInGroup && picking && !group.id && <ProjectLinksPanel inGroup links={links} query="" onLinked={linked} />}
          <ChannelRows rows={group.rows} page={page} post={post} openId={openId} onOpen={setOpenId} />
        </section>
      ))}
    </div>
  );
}
