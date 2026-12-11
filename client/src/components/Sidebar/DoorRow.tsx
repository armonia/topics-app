/**
 * A ROW THAT IS THE DOOR TO A SYSTEM TAB: Automations, Agents, Board, System.
 *
 * These rows stay in the column whether their tab is open or not, and they
 * used to paint the selected card whenever the tab was merely open, with no
 * circle to close it and no right-click menu (10/12, the owner: «they are
 * tabs too, always active and not closable, and their right click shows
 * nothing»). Now they read like every other tab row: the selected card only
 * when focused, the open fill when open, the circle that closes the tab, and a
 * menu that opens or closes it (plus whatever the row adds, e.g. pinning).
 *
 * The row is the clickable surface itself (role treeitem, Enter and Space
 * open), so the circle can live inside it. The menu goes to the body in a
 * portal (the column moves its rows with transforms, which would carry a
 * `fixed` menu with them), and a portal bubbles to its React parent: a click
 * or a right click that comes from the menu neither opens the tab nor opens
 * the menu again. Holding a finger on the row opens the same menu.
 */
import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X, ArrowUpRight } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { useMobile } from '@/hooks/useMobile';
import { useLongPress, openContextMenuAt } from '@/hooks/useLongPress';
import { Menu } from '@/ui/primitives/Menu';
import type { MenuItemModel } from '@/ui/primitives/menu-model';
import { sidebarRowCard, ROW_CARD, ROW_ACTIONS, ROW_ACTION_BOX, ROW_PX, ROW_H, ROW_INSET } from '@/lib/selectionStyles';
import { TabStateRail } from './TabStateRing';

export interface DoorRowMenuExtra {
  item: MenuItemModel;
  run: () => void;
}

export function DoorRow({ paneId, name, testId, title, focused, open, onOpen, onClose, menuExtra = [], rowProps, children }: {
  paneId: string;
  /** The tab's name, for the circle's and the menu's labels. */
  name: string;
  testId: string;
  title?: string;
  /** The tab is the one in front: the selected card. */
  focused: boolean;
  /** The tab is open somewhere: the open fill and the closing circle. */
  open: boolean;
  onOpen: () => void;
  onClose?: () => void;
  /** Rows' own menu entries, after Open/Close. */
  menuExtra?: DoorRowMenuExtra[];
  /** Drag and long-press handlers of a row that has them (the Board). */
  rowProps?: HTMLAttributes<HTMLDivElement> & Record<string, unknown>;
  children: ReactNode;
}) {
  const tr = useT();
  const { isTouch } = useMobile();
  const press = useLongPress(openContextMenuAt, { enabled: isTouch });
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const items: MenuItemModel[] = [
    open && onClose
      ? { id: 'close', label: tr('common.close'), icon: X }
      : { id: 'open', label: tr('sidebar.openTab'), icon: ArrowUpRight },
    ...menuExtra.map((e) => e.item),
  ];
  const select = (id: string) => {
    if (id === 'close') onClose?.();
    else if (id === 'open') onOpen();
    else menuExtra.find((e) => e.item.id === id)?.run();
  };
  return (
    <div
      role="treeitem"
      aria-selected={focused}
      tabIndex={0}
      title={title}
      data-testid={testId}
      data-tab-state={open ? 'open' : 'closed'}
      {...rowProps}
      {...press.handlers}
      data-pressing={press.pressed || undefined}
      onClick={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        if (press.consumeClick()) return;
        onOpen();
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!e.currentTarget.contains(e.target as Node)) return;
        setMenu({ x: e.clientX, y: e.clientY });
      }}
      className={`group ${ROW_CARD} flex flex-shrink-0 cursor-default items-center gap-2 leading-none ${ROW_PX} ${ROW_H} select-none outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
        sidebarRowCard({ focused, tab: open ? 'open' : 'closed' })
      }`}
      style={{ width: `calc(100% - ${ROW_INSET * 2}px)` }}
    >
      {children}
      {open && onClose && (
        <TabStateRail className={`${ROW_ACTIONS} ${ROW_ACTION_BOX}`} paneId={paneId} name={name} onCloseTab={onClose} />
      )}
      {menu && createPortal(
        <Menu items={items} x={menu.x} y={menu.y} ariaLabel={name} onSelect={select} onClose={() => setMenu(null)} />,
        document.body,
      )}
    </div>
  );
}
