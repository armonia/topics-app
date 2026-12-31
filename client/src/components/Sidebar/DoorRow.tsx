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
 * open), so the circle can live inside it. The menu is the column's shared
 * cursor menu (ContextMenuPortal and RowMenuItem, like every other row), and
 * a portal bubbles to its React parent: a click
 * or a right click that comes from the menu neither opens the tab nor opens
 * the menu again. Holding a finger on the row opens the same menu.
 */
import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { X, ArrowUpRight, type LucideIcon } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { useMobile } from '@/hooks/useMobile';
import { useLongPress, openContextMenuAt } from '@/hooks/useLongPress';
import { ContextMenuPortal } from '@/components/Shared/ContextMenuPortal';
import { sidebarRowCard, ROW_CARD, ROW_ACTIONS, ROW_ACTION_BOX, ROW_PX, ROW_ONE, ROW_INSET, NAV_TILE, rowIndent } from '@/lib/selectionStyles';
import { TabStateRail } from './TabStateRing';
import { RowMenuItem } from './RowMenuItem';
import { ElsewhereGlyph } from './ElsewhereGlyph';

export interface DoorRowMenuExtra {
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
  testId?: string;
}

// A tile's closing circle is a smaller glyph in the full-size button, so it clears the name without shrinking the target (card 76c69af7).
const TILE_CLOSE_GLYPH = 12;

export function DoorRow({ paneId, name, testId, title, focused, open, onOpen, onClose, menuExtra = [], rowProps, tile = false, depth, ariaLabel, children }: {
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
  /** A tile of the nav row (LAYOUT-43): glyph over name, the row owns inset and gap. */
  tile?: boolean;
  /** A row under another one: how many steps in (`rowIndent`). */
  depth?: number;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const tr = useT();
  const { isTouch } = useMobile();
  const press = useLongPress(openContextMenuAt, { enabled: isTouch });
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const closeMenu = () => setMenu(null);
  return (
    <div
      role="treeitem"
      aria-selected={focused}
      aria-label={ariaLabel}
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
      className={tile
        ? `group relative ${ROW_CARD} ${NAV_TILE} cursor-default ${sidebarRowCard({ focused, tab: open ? 'open' : 'closed', inline: true })}`
        : `group ${ROW_CARD} flex flex-shrink-0 cursor-default items-center gap-2 leading-none ${ROW_PX} ${ROW_ONE} select-none ${
          sidebarRowCard({ focused, tab: open ? 'open' : 'closed' })
        }`}
      style={tile ? undefined : depth !== undefined ? { marginLeft: rowIndent(depth) } : { width: `calc(100% - ${ROW_INSET * 2}px)` }}
    >
      {children}
      {open && <span className={tile ? 'absolute left-1 top-1' : 'flex-shrink-0'}><ElsewhereGlyph paneId={paneId} /></span>}
      {open && onClose && (
        <TabStateRail className={`${ROW_ACTIONS} ${ROW_ACTION_BOX}`} glyphSize={tile ? TILE_CLOSE_GLYPH : undefined} paneId={paneId} name={name} onCloseTab={onClose} />
      )}
      {menu && (
        <ContextMenuPortal open width="row" x={menu.x} y={menu.y} onClose={closeMenu} ariaLabel={name}>
          {open && onClose
            ? <RowMenuItem icon={X} label={tr('common.close')} onClick={() => { onClose(); closeMenu(); }} />
            : <RowMenuItem icon={ArrowUpRight} label={tr('sidebar.openTab')} onClick={() => { onOpen(); closeMenu(); }} />}
          {menuExtra.map((e) => (
            <RowMenuItem key={e.id} icon={e.icon} label={e.label} testId={e.testId} onClick={() => { e.run(); closeMenu(); }} />
          ))}
        </ContextMenuPortal>
      )}
    </div>
  );
}
