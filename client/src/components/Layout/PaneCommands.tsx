/**
 * The commands of the pane in front, on the bar that carries its name
 * (CHROME-UNDER-04): the window's title row, the strip of tabs, the phone's
 * title, the bar of a cell inside a project. No pane keeps a fixed row of its
 * own under the bar, so what scrolls in it can pass behind.
 *
 * `tiers` are widths of that bar, ascending: `children` receives how many of
 * them it reaches, and draws what fits. 0 is «no room»: one button that opens
 * everything (`CommandsMenu`). On the strip of tabs
 * the room is what the tabs leave; the phone is always 0.
 */
import '../../lib/i18n-pane-commands';
import { SlidersHorizontal } from 'lucide-react';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { useT } from '../../hooks/useT';
import { usePaneAlive } from '../../state/paneLiveness';
import { Button } from '../../ui/primitives/Button';
import { Menu } from '../Shared/Menu';
import { TitleCommandsSlot } from './titleCommandsSlot';

/** The project before the name, on a title that also carries the project's tools. */
const PROJECT_CRUMB = 150;
const TAB_GAP = 6;
/** What the steps leave to a title and its air, and what the strip's «+» keeps at the end of the tabs. */
const TITLE_ROOM = 160;
const PLUS_ROOM = 40;

/** How many steps the bar reaches, and the pixels it has past the last of them. */
interface Room { tier: number; spare: number; strip: boolean }
const NO_ROOM: Room = { tier: 0, spare: 0, strip: false };

function useTier(slot: HTMLElement | null, tiers: readonly number[], reserve: number, usesSpare: boolean): Room {
  // Kept with the bar it was read on: on another one, or on none, it says nothing.
  const [measured, setMeasured] = useState<{ slot: HTMLElement | null; room: Room }>({ slot: null, room: NO_ROOM });
  const shown = useRef(measured);
  const key = tiers.join();
  useLayoutEffect(() => {
    const row = slot?.closest('[data-command-row]');
    if (!row) return;
    const steps = key.split(',').map(Number);
    // Inside a project the same row holds its tools and its name too: what they
    // take is not the page's, or its commands would squeeze the title away.
    const tools = row.querySelector<HTMLElement>('[data-testid="title-project-tools"]');
    // On a strip the tabs keep their own width: past the room of a title, what
    // they take is not the page's, or its commands would cut the names.
    const tabs = row.querySelector<HTMLElement>('[data-tab-list]');
    const strip = row.matches('[data-command-row="strip"]');
    // Under a divider the commands stay as they are: one drawing when it is let go, with the tabs'.
    let dragging = false;
    const read = (commit: (apply: () => void) => void) => {
      if (dragging) return;
      // At their width at rest: what a tab takes beyond it for a long name is the room the commands leave.
      const widthOf = (el: HTMLElement) => Number(el.dataset.restWidth) || el.offsetWidth;
      const names = tabs ? Array.from(tabs.children).reduce((sum, el) => sum + widthOf(el as HTMLElement) + TAB_GAP, PLUS_ROOM) : 0;
      const taken = strip ? Math.max(0, names - TITLE_ROOM) : tools?.offsetWidth ? tools.offsetWidth + PROJECT_CRUMB : 0;
      const wide = row.clientWidth - taken - reserve;
      const tier = steps.filter((w) => wide >= w).length;
      // In steps of 20: a window dragged by a pixel draws nothing again.
      const spare = !usesSpare ? 0 : Math.max(0, Math.floor((wide - (steps[tier - 1] ?? 0)) / 20) * 20);
      const now = shown.current;
      if (now.slot === slot && now.room.tier === tier && now.room.spare === spare && now.room.strip === strip) return;
      shown.current = { slot, room: { tier, spare, strip } };
      commit(() => setMeasured(shown.current));
    };
    // In the frame of the change (`flushSync`): a task later, the bar would be painted once past its edge.
    const ro = new ResizeObserver(() => read(flushSync));
    ro.observe(row);
    if (tools) ro.observe(tools);
    // A tab opened or closed moves the room without resizing the row.
    const mo = new MutationObserver(() => read((apply) => apply()));
    if (tabs) mo.observe(tabs, { childList: true, subtree: true, attributeFilter: ['data-rest-width'] });
    read((apply) => apply());
    const onResizeStart = () => { dragging = true; };
    const onResizeEnd = () => { dragging = false; read((apply) => apply()); };
    window.addEventListener('topics:pane-resize-start', onResizeStart);
    window.addEventListener('topics:pane-resize-end', onResizeEnd);
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('topics:pane-resize-start', onResizeStart);
      window.removeEventListener('topics:pane-resize-end', onResizeEnd);
    };
  }, [slot, key, reserve, usesSpare]);
  return measured.slot === slot ? measured.room : NO_ROOM;
}

export function PaneCommands({ tiers, reserve = 0, children }: {
  tiers: readonly number[];
  /** Pixels a state of the page takes on the bar before its commands. A `children` that does not read `spare` is drawn again at a step only. */
  reserve?: number;
  children: (tier: number, spare: number, strip: boolean) => ReactNode }) {
  const slot = useContext(TitleCommandsSlot);
  const alive = usePaneAlive();
  const { tier, spare, strip } = useTier(slot, tiers, reserve, children.length > 1);
  // The bar is one for all the panes of the cell: only the one in front writes on it.
  return slot && alive ? createPortal(children(tier, spare, strip), slot) : null;
}

/** Everything the bar has no room for, behind one button; `count` says how much of it is in force. */
export function CommandsMenu({ label, count = 0, testId, openRef, buttonRef, panel, icon, children }: {
  label?: string; count?: number; testId: string; children: ReactNode;
  /** For a shortcut whose field is in here: opens the sheet. */
  openRef?: MutableRefObject<(() => void) | null>;
  /** The button, for something of the page that hangs from it. */
  buttonRef?: RefObject<HTMLButtonElement | null>;
  /** What the page shows beside its content: a command of the sheet that changes it closes the sheet, or it would cover it. */
  panel?: string;
  /** In place of the sliders, where the button stands for more than filters. */
  icon?: ReactNode;
}) {
  const tr = useT();
  const ownRef = useRef<HTMLButtonElement>(null);
  const anchorRef = buttonRef ?? ownRef;
  const [open, setOpen] = useState(false);
  const [seenPanel, setSeenPanel] = useState(panel);
  if (panel !== seenPanel) {
    setSeenPanel(panel);
    setOpen(false);
  }
  useEffect(() => {
    if (!openRef) return;
    openRef.current = () => setOpen(true);
    return () => { openRef.current = null; };
  }, [openRef]);
  const name = label ?? tr('paneCommands.open');
  return (
    <>
      <Button
        buttonRef={anchorRef} testId={`${testId}-open`} hasPopup="dialog" expanded={open} size="sm"
        label={count ? `${name}, ${tr('paneCommands.active', { n: count })}` : name} title={name}
        onClick={() => setOpen((v) => !v)} className="relative w-8 coarse:h-11 coarse:w-11"
      >
        {icon ?? <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />}
        {count > 0 && <span data-testid={`${testId}-count`} className="absolute right-0 top-0 min-w-4 rounded-full bg-primary px-1 text-center text-mini leading-4 text-white">{count}</span>}
      </Button>
      <Menu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} align="right" width="panel" role="dialog" unmanagedFocus ariaLabel={name} testId={`${testId}-sheet`} className="max-h-[70vh] overflow-y-auto">
        {/* A command that opens something in the page (`data-opens-in-page`) takes the sheet away with it. */}
        <div onClick={(e) => { if ((e.target as Element).closest('[data-opens-in-page]')) setOpen(false); }}>{children}</div>
      </Menu>
    </>
  );
}
