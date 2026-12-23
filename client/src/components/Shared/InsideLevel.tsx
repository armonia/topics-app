/**
 * A LEVEL DRAWN IN PLACE OF ITS HOST'S ROWS (see `LevelFrame`): «‹ Title», then
 * the same content the level has beside its row.
 *
 * To the popover registry it is a child surface of the host, exactly as a level
 * beside it is, so Escape closes this one and leaves the host up; and it hosts
 * levels of its own, which take its place in turn.
 */
import { useEffect, useRef } from 'react';
import { ChevronLeft } from 'lucide-react';
import { useDismissable } from '../../hooks/useDismissable';
import { firstMenuItem, openingField, useMenuKeyboard } from '../../hooks/useMenuKeyboard';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import type { MenuWidth } from '../../lib/popoverStyles';
import { menuRowClass } from '../Sidebar/menuRow';
import { LevelFrame } from './LevelFrame';
import { LevelInsideContext, type LevelHostFrame } from './levelFrameContext';

interface InsideLevelProps {
  title: string;
  role: 'menu' | 'dialog';
  /** The host's own role: stepping inside never changes the panel's width. */
  width: MenuWidth;
  triggerRef: React.RefObject<HTMLElement | null>;
  hostRefs: LevelHostFrame['hosts'];
  /** Opened from the keyboard: the focus goes to the level's first row. */
  focusFirst: boolean;
  /** Give the level the focus on open, so the arrows work. Not on a touch sheet. */
  quietFocus: boolean;
  showBack: boolean;
  className: string;
  ariaLabel: string;
  testId?: string;
  onClose: () => void;
  children: React.ReactNode;
}

export function InsideLevel({
  title, role, width, triggerRef, hostRefs, focusFirst, quietFocus, showBack, className, ariaLabel, testId, onClose, children,
}: InsideLevelProps) {
  const tr = useT();
  const { isMobile } = useMobile();
  const levelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useDismissable({ open: true, onClose, refs: [triggerRef, levelRef], exclusive: false, hostRefs, restoreToAnchor: true });
  const onKeyDown = useMenuKeyboard({ panelRef: levelRef });

  useEffect(() => {
    const level = levelRef.current;
    const body = bodyRef.current;
    if (!level || !body || level.contains(document.activeElement)) return;
    const field = quietFocus ? openingField(body) : null;
    const target = field ?? (focusFirst ? firstMenuItem(body) : null) ?? (quietFocus ? level : null);
    target?.focus({ preventScroll: true });
  }, [focusFirst, quietFocus]);

  return (
    <LevelFrame width={width}>
      <div
        ref={levelRef}
        role={role}
        tabIndex={-1}
        aria-label={ariaLabel}
        data-testid={testId}
        data-level="inside"
        onKeyDown={onKeyDown}
        className="outline-none"
      >
        {showBack && (
          // Sticky on an opaque ground: a long list must not scroll the way back off.
          <button
            type="button"
            role="menuitem"
            data-testid="level-back"
            aria-label={tr('menu.level.back', { name: title })}
            onClick={onClose}
            className={`${menuRowClass(isMobile)} sticky top-0 z-10 mb-1 border-b border-app-border font-semibold`}
            style={{ backgroundColor: 'var(--popover-bg, var(--bg-surface))' }}
          >
            <ChevronLeft size={14} className="flex-shrink-0 text-app-text-tertiary" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-left">{title}</span>
          </button>
        )}
        <div ref={bodyRef} className={className}>
          <LevelInsideContext.Provider value={true}>{children}</LevelInsideContext.Provider>
        </div>
      </div>
    </LevelFrame>
  );
}
