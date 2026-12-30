/**
 * THE HISTORY OF A TERMINAL BEHIND THE TITLE BAR (CHROME-UNDER-05).
 *
 * The grid cannot rise: its rows are the program's screen, and a row behind the
 * bar is a row of vim lost. So the grid stays whole below the bar, and the
 * strip above it draws the rows of the history right above the first one on
 * screen, in the terminal's own font and colours: scrolling, a line leaves the
 * grid and goes on behind the bar. A program on the whole screen (the alternate
 * buffer) and a shell just opened have no rows above, and the strip is empty.
 */
import type { IBufferCell, ITheme, Terminal } from '@xterm/xterm';

const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'] as const;

/** The 256 colours: the theme's sixteen, the 6x6x6 cube, the greys. */
export function paletteColor(theme: ITheme, index: number): string {
  if (index < 16) return theme[ANSI[index]!] ?? 'currentColor';
  if (index >= 232) { const v = 8 + (index - 232) * 10; return `rgb(${v} ${v} ${v})`; }
  const n = index - 16;
  const step = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${step(Math.floor(n / 36))} ${step(Math.floor(n / 6) % 6)} ${step(n % 6)})`;
}

const rgb = (n: number) => `rgb(${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255})`;

function styleOf(cell: IBufferCell, theme: ITheme): string {
  let fg = cell.isFgDefault() ? theme.foreground ?? 'currentColor' : cell.isFgPalette() ? paletteColor(theme, cell.getFgColor()) : rgb(cell.getFgColor());
  let bg = cell.isBgDefault() ? '' : cell.isBgPalette() ? paletteColor(theme, cell.getBgColor()) : rgb(cell.getBgColor());
  if (cell.isInverse()) [fg, bg] = [bg || 'var(--bg-surface)', fg];
  return `color:${fg};${bg ? `background:${bg};` : ''}${cell.isBold() ? 'font-weight:bold;' : ''}${cell.isItalic() ? 'font-style:italic;' : ''}${cell.isDim() ? 'opacity:.5;' : ''}${cell.isUnderline() ? 'text-decoration:underline;' : ''}`;
}

/** Draws in `strip` the `count` rows above the first on screen; says whether there is any. */
export function drawHistoryRows(term: Terminal, strip: HTMLElement, count: number, theme: ITheme): boolean {
  const buffer = term.buffer.active;
  const first = buffer.type === 'normal' ? buffer.viewportY : 0;
  const lines: HTMLElement[] = [];
  let cell: IBufferCell | undefined;
  for (let y = Math.max(0, first - count); y < first; y++) {
    const row = document.createElement('div');
    const line = buffer.getLine(y);
    let run: HTMLSpanElement | null = null;
    let style = '';
    let text = '';
    const flush = () => { if (run) run.textContent = text; };
    for (let x = 0; line && x < Math.min(line.length, term.cols); x++) {
      cell = line.getCell(x, cell);
      if (!cell || cell.getWidth() === 0) continue;
      const next = styleOf(cell, theme);
      if (!run || next !== style) {
        flush();
        run = document.createElement('span');
        run.style.cssText = style = next;
        text = '';
        row.append(run);
      }
      text += cell.getChars() || ' ';
    }
    flush();
    lines.push(row);
  }
  strip.replaceChildren(...lines);
  return lines.length > 0;
}
