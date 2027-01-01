import type { HTMLAttributes, ReactNode } from 'react';
import { secondLineStyle } from './secondLineStyle';
import { ExternalLink, Link as LinkIcon, type LucideIcon } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { cn } from '../../lib/utils';
import { ROW_CARD, ROW_GAP, ROW_ONE, ROW_LEAD_SLOT, ROW_PX, ROW_WIDTH_SCOPE, TAB_LABEL_TYPE, rowIndent, sidebarRowCard } from '../../lib/selectionStyles';
import { RowButton } from '@/ui/primitives/Button';
import { RowTitle } from './RowEnd';

/**
 * A card or a page under the chat it belongs to: the row every other child has,
 * icon in the arrow's column, name, end. A press opens what it names; the
 * right-click and the long press offer the same, and its link.
 */
export function NestedRow({ icon: Icon, iconInk = 'text-app-text-tertiary', second, name, title = name, depth, onOpen, openLabel, linkOf, sign, under, beside, end, ...rest }: {
  icon: LucideIcon;
  /** The icon is the sign of its state, in the ink of that. */
  iconInk?: string;
  /** What it waits for, under the name. */
  second?: string;
  name: string;
  title?: string;
  depth: number;
  onOpen: () => void;
  /** «Open» in the menu, in the words of what it opens. */
  openLabel: string;
  /** Its address, asked for when it is copied. */
  linkOf: () => string;
  /** The sign of its state, one step after the name. */
  sign?: ReactNode;
  under?: ReactNode;
  beside?: ReactNode;
  end?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'onClick'>) {
  const tr = useT();
  const copy = useCopyWithToast();
  const menu = useObjectMenu({
    label: name,
    items: [
      { id: 'open', label: openLabel, icon: ExternalLink, run: onOpen },
      { id: 'copy-link', label: tr('objectMenu.copyLink'), icon: LinkIcon, run: () => copy(linkOf()) },
    ],
  });
  return (
    <div
      {...rest}
      {...menu.target}
      title={title}
      className={cn(`${ROW_CARD} ${ROW_WIDTH_SCOPE} flex min-w-0 items-center ${ROW_GAP} ${ROW_ONE} ${ROW_PX} ${TAB_LABEL_TYPE} cursor-pointer`, sidebarRowCard({}))}
      style={{ marginLeft: rowIndent(depth) }}
      // The whole row answers, its end too; the button inside is for the keyboard, and its press arrives here.
      // The menu is a portal: its own presses come up here too and are not the row's.
      onClick={(e) => { if (e.currentTarget.contains(e.target as Node)) onOpen(); }}
    >
      <span className={ROW_LEAD_SLOT}><Icon size={13} aria-hidden="true" className={iconInk} /></span>
      <RowButton className="relative flex h-full min-w-0 flex-1 items-center hover:bg-transparent! coarse:min-h-0!">
        <span className="row-words flex min-w-0 flex-1 flex-col justify-center text-left" style={secondLineStyle(1)}>
          <RowTitle><span data-row-name="nested" className="truncate-tight">{name}</span>{sign}</RowTitle>
          {second && <span className="truncate-tight row-second" data-testid="row-waits" title={second}>{second}</span>}
        </span>
        {under}
      </RowButton>
      {beside}
      {end}
      {menu.menu}
    </div>
  );
}
