/**
 * THE PIECES OF A BREADCRUMB, one look for the two that exist: the levels before
 * a window's title (`Layout/TitleTrail`) and the file path above the editor
 * (`Editor/BreadcrumbNav`).
 *
 * A segment is a level: it opens that level when it leads somewhere, otherwise
 * the menu of what stands beside it. A separator that is a door opens the menu
 * of the level it leads into, so the last piece has its siblings too and its
 * own clicks stay free (a title is renamed with a double click).
 */
import { useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { NO_DRAG_REGION } from '../../lib/shell/dragRegion';
import { menuRowClass } from '../Sidebar/menuRow';
import { Menu } from './Menu';

/** What a level's menu draws, mounted only while it is open. */
export type LevelMenu = (close: () => void) => ReactNode;

export interface LevelChoice {
  key: string;
  label: string;
  icon?: ReactNode;
  current?: boolean;
  onSelect: () => void;
}

/** The rows of a level's menu. `null` = still being read. */
export function LevelChoices({ choices }: { choices: readonly LevelChoice[] | null }) {
  const tr = useT();
  const { isMobile } = useMobile();
  if (!choices || choices.length === 0) {
    return <div className="px-3 py-1.5 text-compact text-app-text-muted">{tr(choices ? 'breadcrumb.empty' : 'common.loading')}</div>;
  }
  return choices.map((choice) => (
    <button
      key={choice.key}
      type="button"
      role="menuitemradio"
      aria-checked={!!choice.current}
      data-testid="breadcrumb-choice"
      onClick={choice.onSelect}
      className={`${menuRowClass(isMobile)} text-left ${choice.current ? 'font-medium' : ''}`}
    >
      {choice.icon && <span className="flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center">{choice.icon}</span>}
      <span className={`min-w-0 flex-1 truncate ${choice.current ? 'text-primary' : ''}`}>{choice.label}</span>
    </button>
  ));
}

/** The button of a level: it leads somewhere, or opens the level's menu under itself. */
function LevelButton({ menuName, onOpen, menu, hint, named = false, testId, className, gives, children }: {
  menuName: string;
  onOpen?: () => void;
  menu?: LevelMenu;
  hint?: string;
  /** The hint is the button's name too; without it the button is named by its text. */
  named?: boolean;
  testId: string;
  className: string;
  /** How readily it shrinks beside what follows it. */
  gives?: number;
  children: ReactNode;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const opensMenu = !onOpen && !!menu;
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        data-testid={testId}
        aria-label={named ? hint : undefined}
        title={hint}
        aria-haspopup={opensMenu ? 'menu' : undefined}
        aria-expanded={opensMenu ? open : undefined}
        onClick={onOpen ?? (() => setOpen((was) => !was))}
        className={`app-no-drag ${className}`}
        style={gives ? { flexShrink: gives } : undefined}
        {...NO_DRAG_REGION}
      >
        {children}
      </button>
      {opensMenu && (
        <Menu open={open} anchorRef={anchorRef} onClose={close} testId="breadcrumb-menu" ariaLabel={menuName}>
          {open && menu(close)}
        </Menu>
      )}
    </>
  );
}

/** One level: `onOpen` leads there, without it the click opens `menu`. */
export function BreadcrumbSegment({ label, icon, onOpen, menu, className = '', gives }: {
  label: string;
  /** Drawn in place of the name, where there is no room for both. */
  icon?: ReactNode;
  onOpen?: () => void;
  menu?: LevelMenu;
  className?: string;
  gives?: number;
}) {
  const tr = useT();
  const beside = tr('breadcrumb.beside', { name: label });
  return (
    // A name cut for room is read whole under the pointer.
    <LevelButton testId="breadcrumb-segment" menuName={beside} hint={icon && !onOpen ? beside : label} named={!!icon} onOpen={onOpen} menu={menu} className={className} gives={gives}>
      {icon ?? <span className="min-w-0 truncate">{label}</span>}
    </LevelButton>
  );
}

/** Between two levels: a mark, or with `menu` the door to what the next one stands beside. */
export function BreadcrumbSeparator({ size = 10, next = '', menu }: {
  size?: number;
  /** The level it leads into, for the door's name. */
  next?: string;
  menu?: LevelMenu;
}) {
  const tr = useT();
  if (!menu) return <ChevronRight size={size} className="mx-0.5 flex-shrink-0 text-app-text-faint" aria-hidden="true" />;
  const name = tr('breadcrumb.beside', { name: next });
  return (
    <LevelButton
      testId="breadcrumb-door"
      menuName={name}
      hint={name}
      named
      menu={menu}
      className="flex h-6 w-4 flex-shrink-0 items-center justify-center rounded-sm text-app-text-faint transition-colors hover:bg-app-hover hover:text-app-text aria-expanded:bg-app-hover aria-expanded:text-app-text coarse:h-11 coarse:w-7"
    >
      <ChevronRight size={size} aria-hidden="true" />
    </LevelButton>
  );
}
