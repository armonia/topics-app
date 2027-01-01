/**
 * A project's chat channel as a row among its chats: the same box, height and
 * trailing order, with the service's mark as the one sign that it is a channel.
 * A click reads it. Nothing on the row or in its menu writes to the channel.
 */
import { memo } from 'react';
import { BookOpen, CheckCheck, Copy, MessagesSquare, SlidersHorizontal, } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { CHANNEL_MARKS } from '../../lib/brandIcons';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { ROW_EXIT_ATTR } from '../../lib/rowExit';
import { ROW_CARD, ROW_GAP, ROW_GLYPH, ROW_ONE, ROW_LEAD_SLOT, ROW_PX, ROW_WIDTH_SCOPE, TAB_LABEL_TYPE, rowIndent, sidebarRowCard } from '../../lib/selectionStyles';
import { markChannelRead, openChannel } from '../../state/channelColumn';
import { setAgentsPlace } from '../Agents/agentsNav';
import { channelBrand } from '../Agents/channelBrand';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { rowState } from '../../lib/rowState';
import { RowEnd, RowSign, RowTitle } from './RowEnd';
import { RowLine } from './RowLine';

export const ChannelRow = memo(function ChannelRow({ item, depth, focused, open }: { item: SidebarItem; depth: number; focused: boolean; open: boolean }) {
  const tr = useT();
  const copy = useCopyWithToast();
  const channel = item.channel!;
  const name = item.name || tr('channelRow.unnamed');
  const Mark = CHANNEL_MARKS[channelBrand(channel.service)];
  const read = () => openChannel(channel.chat);
  const state = channel.down ? 'error' as const : rowState({ tier: null, working: channel.state === 'working', news: focused ? 0 : channel.unread });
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
      className={`group ${ROW_CARD} ${ROW_WIDTH_SCOPE} flex items-center ${ROW_GAP} ${ROW_ONE} ${ROW_PX} cursor-pointer select-none ${TAB_LABEL_TYPE} ${sidebarRowCard({ focused, open, tab: open ? 'open' : 'closed' })}`}
      style={{ marginLeft: rowIndent(depth) }}
      // The menu is a portal inside this row, and its clicks bubble here.
      onClick={(e) => { if (e.currentTarget.contains(e.target as Node)) read(); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); read(); }
        const next = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : null;
        if (next) { e.preventDefault(); (next as HTMLElement).focus(); }
      }}
    >
      <span className={ROW_LEAD_SLOT} data-row-glyph-slot="glyph" aria-hidden="true">
        {Mark ? <Mark className="h-3.5 w-3.5 text-app-text-secondary" /> : <MessagesSquare size={ROW_GLYPH} className="text-app-text-secondary" />}
      </span>
      <span className="row-words flex min-w-0 flex-1 flex-col justify-center"><RowTitle>
        <span data-row-name="channel" title={name} className={`truncate-tight ${channel.unread > 0 && !focused ? 'font-semibold text-app-text' : ''}`}>{name}</span>
        {/* Down is a fall: the red sign and its word, like a chat that failed. */}
        <RowSign
          state={state}
          count={channel.unread}
          label={channel.down ? channel.why ?? tr('channelRow.downWhy') : state === 'working' ? tr('channelRow.answering') : undefined}
          fell={channel.down}
        />
      </RowTitle>{state === 'working' && <RowLine work={null} leads={1} />}</span>
      <RowEnd
        state={state}
        last={channel.last}
        word={channel.down ? tr('channelRow.down') : undefined}
      />
      {menu.menu}
    </div>
  );
});
