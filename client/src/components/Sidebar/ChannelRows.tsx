/**
 * A project's channels, together and before its chats: three, then one row that
 * unrolls the others under itself (`foldChannels`). The row stays where it is,
 * open or closed, so a second press is in the same place.
 */
import type { ReactNode } from 'react';
import { ChevronsDown, ChevronsUp } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { foldChannels } from '../../lib/channelColumn';
import { ROW_CARD, ROW_GAP, ROW_LEAD_SLOT, ROW_ONE, ROW_PX, TAB_LABEL_TYPE, rowIndent, sidebarRowCard } from '../../lib/selectionStyles';
import { DisclosureBody } from '../Chat/DisclosureBody';
import { useObjectMenu } from '../Shared/ObjectMenu';
import { FoldArrow } from '../../ui/primitives/FoldArrow';

export function ChannelRows({ channels, depth, open, onToggle, inFront, whole, renderRow }: {
  channels: readonly SidebarItem[];
  depth: number;
  open: boolean;
  onToggle: () => void;
  inFront: (item: SidebarItem) => boolean;
  /** A search is on: what it found is all in sight. */
  whole: boolean;
  renderRow: (item: SidebarItem) => ReactNode;
}) {
  const { shown, folded } = foldChannels(channels, (item) => whole || item.notificationCount > 0 || inFront(item));
  return (
    <>
      {shown.map(renderRow)}
      {folded.length > 0 && <MoreChannels count={folded.length} depth={depth} open={open} onToggle={onToggle} />}
      {/* Moved by the column like the project's own rows (`useSidebarRowFlip`), hence `followContent`. */}
      <DisclosureBody open={open && folded.length > 0} className="flex flex-col" followContent={false}>
        {() => folded.map(renderRow)}
      </DisclosureBody>
    </>
  );
}

function MoreChannels({ count, depth, open, onToggle }: { count: number; depth: number; open: boolean; onToggle: () => void }) {
  const tr = useT();
  const label = tr('channelRow.more', { n: count });
  const menu = useObjectMenu({
    label,
    testId: 'channel-more-menu',
    items: [{ id: 'toggle', label: tr(open ? 'objectMenu.collapse' : 'objectMenu.expand'), icon: open ? ChevronsUp : ChevronsDown, run: onToggle }],
  });
  return (
    <div
      {...menu.target}
      role="treeitem"
      tabIndex={-1}
      aria-label={label}
      aria-expanded={open}
      data-sidebar-flip=""
      data-testid="channel-more"
      // The menu is a portal inside this row, and its clicks bubble here.
      onClick={(e) => { if (e.currentTarget.contains(e.target as Node)) onToggle(); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); }
        const next = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : null;
        if (next) { e.preventDefault(); (next as HTMLElement).focus(); }
      }}
      className={`group ${ROW_CARD} flex flex-shrink-0 items-center ${ROW_GAP} ${ROW_ONE} ${ROW_PX} cursor-pointer select-none ${TAB_LABEL_TYPE} ${sidebarRowCard({ tab: 'closed' })}`}
      style={{ marginLeft: rowIndent(depth) }}
    >
      <span className={ROW_LEAD_SLOT} data-row-glyph-slot="glyph" aria-hidden="true"><FoldArrow open={open} /></span>
      <span data-row-name="more-channels" className="min-w-0 flex-1 truncate-tight">{label}</span>
      {menu.menu}
    </div>
  );
}
