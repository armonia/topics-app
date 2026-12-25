/**
 * A project's chat channel as a row among its chats: the same box, height and
 * trailing order, with the service's mark as the one sign that it is a channel.
 * A click reads it. Nothing on the row or in its menu writes to the channel.
 */
import { memo } from 'react';
import { BookOpen, CheckCheck, Copy, MessagesSquare, SlidersHorizontal, Unplug } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { CHANNEL_MARKS } from '../../lib/brandIcons';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { ROW_EXIT_ATTR } from '../../lib/rowExit';
import { ROW_CARD, ROW_GAP, ROW_GLYPH, ROW_GLYPH_SLOT, ROW_H, ROW_PX, ROW_TRAIL, TAB_LABEL_TYPE, rowIndent, sidebarRowCard } from '../../lib/selectionStyles';
import { markChannelRead, openChannel } from '../../state/channelColumn';
import { setAgentsPlace } from '../Agents/agentsNav';
import { channelBrand } from '../Agents/channelBrand';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { RelativeTime } from '../Shared/RelativeTime';
import { RowTail } from './RowTail';

export const ChannelRow = memo(function ChannelRow({ item, depth, focused, open }: { item: SidebarItem; depth: number; focused: boolean; open: boolean }) {
  const tr = useT();
  const copy = useCopyWithToast();
  const channel = item.channel!;
  const name = item.name || tr('channelRow.unnamed');
  const Mark = CHANNEL_MARKS[channelBrand(channel.service)];
  const read = () => openChannel(channel.chat);
  const menu = useObjectMenu({
    label: name,
    testId: 'channel-row-menu',
    items: [
      { id: 'read', label: tr('channelRow.read'), icon: BookOpen, run: read },
      channel.unread > 0 && { id: 'mark-read', label: tr('channelRow.markRead'), icon: CheckCheck, run: () => markChannelRead(channel) },
      { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(name) },
      {
        id: 'rules', label: tr('channelRow.rules'), icon: SlidersHorizontal, separated: true,
        run: () => { setAgentsPlace({ view: 'channels' }); window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'agents' } })); },
      },
    ],
  });
  return (
    <div
      {...menu.target}
      data-sidebar-flip=""
      data-testid="channel-side-row"
      data-chat={channel.chat}
      data-down={channel.down || undefined}
      data-tab-state={open ? 'open' : 'closed'}
      {...{ [ROW_EXIT_ATTR]: item.id }}
      role="treeitem"
      aria-selected={focused}
      aria-label={[name, channel.down && tr('channelRow.down')].filter(Boolean).join(', ')}
      tabIndex={focused ? 0 : -1}
      className={`group ${ROW_CARD} flex items-center ${ROW_GAP} ${ROW_H} ${ROW_PX} cursor-pointer select-none ${TAB_LABEL_TYPE} ${sidebarRowCard({ focused, open, tab: open ? 'open' : 'closed' })}`}
      style={{ marginLeft: rowIndent(depth) }}
      // The menu is a portal inside this row, and its clicks bubble here.
      onClick={(e) => { if (e.currentTarget.contains(e.target as Node)) read(); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); read(); }
        const next = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : null;
        if (next) { e.preventDefault(); (next as HTMLElement).focus(); }
      }}
    >
      <span className={ROW_GLYPH_SLOT} data-row-glyph-slot="glyph" aria-hidden="true">
        {Mark ? <Mark className="h-3.5 w-3.5 text-app-text-secondary" /> : <MessagesSquare size={ROW_GLYPH} className="text-app-text-secondary" />}
      </span>
      <span data-row-name="channel" title={name} className={`min-w-0 flex-1 truncate-tight ${channel.unread > 0 && !focused ? 'font-semibold text-app-text' : ''}`}>{name}</span>
      <div className={`${ROW_TRAIL} flex flex-shrink-0 items-center ${ROW_GAP} empty:hidden`}>
        {channel.down && (
          <span data-testid="channel-side-down" className={`flex items-center gap-1 text-mini font-normal ${WARNING_TEXT}`} title={channel.why ?? tr('channelRow.downWhy')}>
            <Unplug size={12} aria-hidden="true" />{tr('channelRow.down')}
          </span>
        )}
      </div>
      <RowTail count={!focused && <NotificationBadge count={channel.unread} testId="channel-side-unread" />}>
        {channel.state === 'working'
          ? <span className="flex w-3.5 justify-center" title={tr('channelRow.answering')} role="img" aria-label={tr('channelRow.answering')}><SparkLoader size={12} activity="think" /></span>
          : <RelativeTime at={channel.last} suffix={tr('activity.updatedAgo', { label: '{label}' })} className="flex-shrink-0 text-mini font-normal tabular-nums text-app-text-tertiary" />}
      </RowTail>
      {menu.menu}
    </div>
  );
});
