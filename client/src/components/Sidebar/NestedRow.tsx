import type { HTMLAttributes, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';
import { ROW_CARD, ROW_GAP, ROW_H, ROW_LEAD_SLOT, ROW_PX, ROW_WIDTH_SCOPE, TAB_LABEL_TYPE, rowIndent, sidebarRowCard } from '../../lib/selectionStyles';

/**
 * A card or a page under the chat it belongs to: the row every other child has,
 * icon in the arrow's column, name, end. It opens what it names and nothing else.
 */
export function NestedRow({ icon: Icon, name, title = name, depth, onOpen, under, beside, end, ...rest }: {
  icon: LucideIcon;
  name: string;
  title?: string;
  depth: number;
  onOpen: () => void;
  under?: ReactNode;
  beside?: ReactNode;
  end?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'onClick'>) {
  return (
    <div
      {...rest}
      title={title}
      className={cn(`${ROW_CARD} ${ROW_WIDTH_SCOPE} flex min-w-0 items-center ${ROW_GAP} ${ROW_H} ${ROW_PX} ${TAB_LABEL_TYPE} cursor-pointer`, sidebarRowCard({}))}
      style={{ marginLeft: rowIndent(depth) }}
      // The whole row answers, its end too; the button inside is for the keyboard, and its press arrives here.
      onClick={onOpen}
    >
      <span className={ROW_LEAD_SLOT}><Icon size={13} aria-hidden="true" className="text-app-text-tertiary" /></span>
      <button type="button" className="relative flex h-full min-w-0 flex-1 items-center text-left">
        <span data-row-name="nested" className="truncate">{name}</span>
        {under}
      </button>
      {beside}
      {end}
    </div>
  );
}
