/**
 * Back and forward (NAV-TRAIL-02), in the column's header and, back alone, in
 * the phone's title. Held, or with the right button, an arrow lists where it can
 * go. One with nowhere to go goes dim and keeps its place.
 */
import { useRef, useState, type PointerEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Menu } from './Menu';
import { PaneTypeIcon } from './PaneTypeIcon';
import { RowMenuItem } from '../Sidebar/RowMenuItem';
import type { TrailWay } from '../../lib/navTrail';
import { go, goToPlace, useNavArrow, type NavPlace } from '../../state/navTrail';
import { ROW_BUTTON_PAIRED, TAB_BUTTON, TAB_BUTTON_PAIRED, tabButton } from '../../lib/selectionStyles';
import { NO_DRAG_REGION } from '../../lib/shell/dragRegion';
import { shortcut } from '../../lib/shortcutLabel';
import { LONG_PRESS_MS, useLongPress } from '../../hooks/useLongPress';
import { useT } from '../../hooks/useT';

const LISTED_MAX = 12;

export function NavArrow({ way, paired }: { way: TrailWay; paired?: 'tab' | 'action' }) {
  const tr = useT();
  const { enabled, places } = useNavArrow(way);
  const anchor = useRef<HTMLButtonElement>(null);
  const [listed, setListed] = useState<NavPlace[] | null>(null);
  const list = () => {
    const next = places().slice(0, LISTED_MAX);
    if (next.length > 0) setListed(next);
  };
  // The finger's hold is the app's own; the mouse has the same one here.
  const hold = useLongPress(list, { enabled });
  const mouse = useRef<{ timer?: ReturnType<typeof setTimeout>; held: boolean }>({ held: false });
  const release = () => clearTimeout(mouse.current.timer);
  const press = (e: PointerEvent) => {
    mouse.current.held = false;
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    release();
    mouse.current.timer = setTimeout(() => { mouse.current.held = true; list(); }, LONG_PRESS_MS);
  };
  const Icon = way === 'back' ? ChevronLeft : ChevronRight;
  const label = tr(way === 'back' ? 'nav.back' : 'nav.forward');
  return (
    <>
      <button
        ref={anchor}
        type="button"
        disabled={!enabled}
        onClick={() => {
          if (hold.consumeClick() || mouse.current.held) { mouse.current.held = false; return; }
          go(way);
        }}
        {...hold.handlers}
        onPointerDown={press}
        onPointerUp={release}
        onPointerLeave={release}
        onContextMenu={(e) => { e.preventDefault(); list(); }}
        data-pressing={hold.pressed || undefined}
        className={`${paired === 'action' ? ROW_BUTTON_PAIRED : paired ? TAB_BUTTON_PAIRED : TAB_BUTTON} ${enabled ? tabButton(!!listed) : 'text-app-text-secondary'} select-none disabled:opacity-40 app-no-drag`}
        {...NO_DRAG_REGION}
        aria-haspopup="menu"
        aria-expanded={!!listed}
        aria-label={label}
        title={`${label} (${shortcut(way === 'back' ? '[' : ']')})`}
        data-testid={`nav-${way}`}
      >
        <Icon size={16} aria-hidden="true" />
      </button>
      {listed && (
        <Menu open anchorRef={anchor} onClose={() => setListed(null)} width="list" ariaLabel={tr(way === 'back' ? 'nav.backTo' : 'nav.forwardTo')} testId="nav-places">
          {listed.map((p) => (
            <RowMenuItem key={p.key} testId="nav-place" label={p.name} glyph={<PaneTypeIcon type={p.type} size={14} className="flex-shrink-0 text-app-text-tertiary" />} onClick={() => { setListed(null); goToPlace(p.at); }} />
          ))}
        </Menu>
      )}
    </>
  );
}

/** The pair, as wide together as the board drew it: 56, so that with the
 *  window's lights the row still fits the column's 256. `action`: in the row of a
 *  strip, as tall as its other buttons. */
export function NavArrows({ size = 'tab' }: { size?: 'tab' | 'action' }) {
  return (
    <div className="flex items-center" data-testid="nav-arrows">
      <NavArrow way="back" paired={size} />
      <NavArrow way="forward" paired={size} />
    </div>
  );
}
