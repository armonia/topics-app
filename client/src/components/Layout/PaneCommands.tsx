/**
 * The commands of the pane in front, on the bar that carries its name
 * (CHROME-UNDER-04): the window's title row, the strip of tabs, the phone's
 * title, the bar of a cell inside a project. No pane keeps a fixed row of its
 * own under the bar, so what scrolls in it can pass behind.
 *
 * `tiers` are widths of that bar, ascending: `children` receives how many of
 * them it reaches, and draws what fits. 0 is «no room»: one button that opens
 * everything (`CommandsMenu`). The strip and the phone are always 0.
 */
import '../../lib/i18n-pane-commands';
import { SlidersHorizontal } from 'lucide-react';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../hooks/useT';
import { usePaneAlive } from '../../state/paneLiveness';
import { Button } from '../../ui/primitives/Button';
import { Menu } from '../Shared/Menu';
import { TitleCommandsSlot } from './titleCommandsSlot';

/** The project before the name, on a title that also carries the project's tools. */
const PROJECT_CRUMB = 110;

function useTier(slot: HTMLElement | null, tiers: readonly number[]): number {
  const [tier, setTier] = useState(0);
  const key = tiers.join();
  useLayoutEffect(() => {
    const row = slot?.closest('[data-command-row="title"]');
    if (!row) { setTier(0); return; }
    const steps = key.split(',').map(Number);
    // Inside a project the same row holds its tools and its name too: what they
    // take is not the page's, or its commands would squeeze the title away.
    const tools = row.querySelector<HTMLElement>('[data-testid="title-project-tools"]');
    const read = () => {
      const taken = tools?.offsetWidth ? tools.offsetWidth + PROJECT_CRUMB : 0;
      setTier(steps.filter((w) => row.clientWidth - taken >= w).length);
    };
    const ro = new ResizeObserver(read);
    ro.observe(row);
    if (tools) ro.observe(tools);
    read();
    return () => ro.disconnect();
  }, [slot, key]);
  return tier;
}

export function PaneCommands({ tiers, children }: { tiers: readonly number[]; children: (tier: number) => ReactNode }) {
  const slot = useContext(TitleCommandsSlot);
  const alive = usePaneAlive();
  const tier = useTier(slot, tiers);
  // The bar is one for all the panes of the cell: only the one in front writes on it.
  return slot && alive ? createPortal(children(tier), slot) : null;
}

/** Everything the bar has no room for, behind one button; `count` says how much of it is in force. */
export function CommandsMenu({ label, count = 0, testId, openRef, children }: {
  label?: string; count?: number; testId: string; children: ReactNode;
  /** For a shortcut whose field is in here: opens the sheet. */
  openRef?: MutableRefObject<(() => void) | null>;
}) {
  const tr = useT();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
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
        <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
        {count > 0 && <span data-testid={`${testId}-count`} className="absolute right-0 top-0 min-w-4 rounded-full bg-primary px-1 text-center text-mini leading-4 text-white">{count}</span>}
      </Button>
      <Menu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} align="right" width="panel" role="dialog" unmanagedFocus ariaLabel={name} testId={`${testId}-sheet`}>
        {children}
      </Menu>
    </>
  );
}
