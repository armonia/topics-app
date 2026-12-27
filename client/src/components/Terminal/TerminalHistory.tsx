/** The strip behind the title bar where a terminal's history goes on (`lib/terminalHistoryRows`). */
import { useEffect, useRef, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { syncContentUnder } from '../../lib/contentUnderBar';
import { drawHistoryRows } from '../../lib/terminalHistoryRows';
import { TERMINAL_FONT_FAMILY, TERMINAL_PADDING_PX } from '../../lib/terminalFont';

export function TerminalHistory({ term, host, ready }: { term: RefObject<{ term: Terminal } | null>; host: RefObject<HTMLElement | null>; ready: boolean }) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = term.current?.term;
    const el = strip.current;
    if (!ready || !t || !el) return;
    let shown = false;
    const draw = () => {
      const rows = host.current?.querySelector<HTMLElement>('.xterm-rows');
      const rowPx = (rows?.offsetHeight ?? 0) / t.rows;
      // A hidden pane, or a phone: nothing above to draw in.
      if (!rows || rowPx < 1 || el.offsetHeight === 0) return;
      // The cells of the grid, to the pixel: xterm spaces its letters to fit them.
      el.style.lineHeight = `${rowPx}px`;
      el.style.letterSpacing = rows.firstElementChild?.firstElementChild ? getComputedStyle(rows.firstElementChild.firstElementChild).letterSpacing : '';
      const any = drawHistoryRows(t, el, Math.ceil(el.offsetHeight / rowPx), t.options.theme ?? {});
      el.toggleAttribute('data-rows-under-bar', any);
      if (any !== shown) { shown = any; syncContentUnder(el); }
    };
    draw();
    const offs = [t.onRender(draw), t.onScroll(draw), t.buffer.onBufferChange(draw)];
    return () => { for (const off of offs) off.dispose(); };
  }, [term, host, ready]);
  return (
    <div
      ref={strip}
      data-testid="terminal-history"
      aria-hidden="true"
      className="pointer-events-none absolute flex flex-col justify-end overflow-hidden whitespace-pre text-prose max-md:hidden"
      style={{
        fontFamily: TERMINAL_FONT_FAMILY,
        // From the top of the pane to the first row of the grid.
        top: 'calc(-1 * var(--chrome-bar-h, 0px))',
        height: `calc(var(--chrome-bar-h, 0px) + ${TERMINAL_PADDING_PX}px)`,
        left: TERMINAL_PADDING_PX,
        right: TERMINAL_PADDING_PX,
      }}
    />
  );
}
