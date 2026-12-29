/**
 * HOW WIDE A TAB OF THE STRIP WOULD LIKE TO BE to say its whole name
 * (LAYOUT-42). Its width at rest is fixed by its type; `tabDensity` gives the
 * room the strip has to spare to the tabs whose name asks for more.
 *
 * Read on the words, never on the drawn tab: a tab already cut says nothing of
 * what it cut. And never under the pointer: a name that changes by itself (a
 * chat that gets its title, a page that loads) would move the tab one is aiming
 * at, so the new want is taken when the pointer leaves the strip.
 */
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Past this a longer name says little more, and the next tabs go far away. */
export const TAB_W_MAX = 320;
/** What stands beside the name: the padding, the icon, the slot at the end and the gaps. */
const BESIDE_NAME = 68;

export interface TabWant {
  id: string;
  label: string;
  restPx: number;
  /** What this type carries beyond the icon and one slot: a board's numbers, a page's address. */
  extraPx: number;
}

export function wantedWidth(textPx: number, { restPx, extraPx }: Pick<TabWant, 'restPx' | 'extraPx'>): number {
  return Math.max(restPx, Math.min(TAB_W_MAX, Math.ceil(textPx) + BESIDE_NAME + extraPx));
}

const NONE: ReadonlyMap<string, number> = new Map();
let ruler: CanvasRenderingContext2D | null = null;

export function useTabWants(stripRef: RefObject<HTMLElement | null>, tabs: readonly TabWant[]) {
  const [wants, setWants] = useState(NONE);
  const latest = useRef(tabs);
  const read = useCallback((underPointer: boolean) => {
    const tab = stripRef.current?.querySelector<HTMLElement>('[data-pane-id]');
    if (!tab) return;
    ruler ??= document.createElement('canvas').getContext('2d');
    if (!ruler) return;
    const style = getComputedStyle(tab);
    ruler.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const measured = latest.current.map((t) => [t.id, wantedWidth(ruler!.measureText(t.label).width, t)] as const);
    setWants((was) => {
      const now = new Map(measured.map(([id, px]) => [id, underPointer ? was.get(id) ?? px : px]));
      return was.size === now.size && [...now].every(([id, px]) => was.get(id) === px) ? was : now;
    });
  }, [stripRef]);
  const key = tabs.map((t) => `${t.id}\t${t.label}\t${t.restPx}\t${t.extraPx}`).join('\n');
  // Before the paint: the first frame of a tab is already as wide as it stays.
  useLayoutEffect(() => {
    latest.current = tabs;
    read(!!stripRef.current?.matches(':hover') && matchMedia('(hover: hover)').matches);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is `tabs` by value: the list is a new array at every render.
  }, [key, read, stripRef]);
  return { wants, readWants: useCallback(() => read(false), [read]) };
}
