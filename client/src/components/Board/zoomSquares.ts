/**
 * THE SQUARES OF A FLIGHT, all on one sheet. There are hundreds of them, and an
 * element with its own animation for each is a layer WebKit has to make before
 * the first frame. Here they are rectangles on one canvas, drawn at the point
 * the flight's clock is at (`useZoomFlight.ts`).
 */
import { between, type Box } from './zoomFlight';

/** How a square looks, read from the element; border and corner scale with its side. */
export interface Paint { fill: string; line: number; stroke: string; radius: string }

/** A square at one moment (0 to 1) of the flight. */
export type Stop = readonly [at: number, box: Box, alpha: number];

export function paintOf(style: CSSStyleDeclaration): Paint {
  return { fill: style.backgroundColor, line: parseFloat(style.borderTopWidth) || 0, stroke: style.borderTopColor, radius: style.borderTopLeftRadius };
}

/** A computed corner on a square of this side: `2px`, `25%`, or `min(2px, 25%)`, the smallest wins. */
export function cornerOf(radius: string, side: number): number {
  const all = [...radius.matchAll(/(-?[\d.]+)(px|%)/g)].map(([, n, unit]) => (unit === '%' ? (Number(n) / 100) * side : Number(n)));
  return all.length ? Math.max(0, Math.min(...all)) : 0;
}

/** Where a square is, and how much of it is seen, `t` into the flight. */
export function speckAt(path: readonly Stop[], t: number): { box: Box; alpha: number } {
  let last = path[0]!;
  for (const stop of path) {
    if (stop[0] >= t) {
      const k = stop[0] === last[0] ? 1 : (t - last[0]) / (stop[0] - last[0]);
      return { box: between(last[1], stop[1], k), alpha: last[2] + (stop[2] - last[2]) * k };
    }
    last = stop;
  }
  return { box: last[1], alpha: last[2] };
}

export class SquareSheet {
  private squares: { paint: Paint; path: readonly Stop[]; corner: number }[] = [];
  private canvas: HTMLCanvasElement | null = null;
  private drawn = -1;

  add(paint: Paint, path: readonly Stop[]): void {
    const side = path[path.length - 1]![1].width;
    this.squares.push({ paint, path, corner: cornerOf(paint.radius, side) / side });
  }

  /** Puts the sheet on top of `front`, which lies on `area`, with the first picture already on it. */
  mount(front: HTMLElement, area: Box): void {
    if (!this.squares.length) return;
    const canvas = document.createElement('canvas'), dpr = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(area.width * dpr);
    canvas.height = Math.ceil(area.height * dpr);
    Object.assign(canvas.style, { position: 'absolute', left: '0', top: '0', width: `${canvas.width / dpr}px`, height: `${canvas.height / dpr}px` });
    canvas.setAttribute('data-zoom-squares-sheet', '');
    canvas.getContext('2d')?.setTransform(dpr, 0, 0, dpr, -area.left * dpr, -area.top * dpr);
    front.append(canvas);
    this.canvas = canvas;
    this.draw(0);
  }

  /** WebKit gives a canvas's memory back late, and caps what they hold in total: empty it as the flight goes. */
  release(): void {
    if (this.canvas) this.canvas.width = this.canvas.height = 0;
    this.canvas = null;
  }

  draw(t: number): void {
    const ctx = this.canvas?.getContext('2d');
    if (!ctx || t === this.drawn) return;
    this.drawn = t;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas!.width, this.canvas!.height);
    ctx.restore();
    for (const { paint, path, corner } of this.squares) {
      const { box, alpha } = speckAt(path, t);
      if (alpha <= 0) continue;
      const radius = corner * box.width;
      ctx.globalAlpha = Math.min(1, alpha);
      ctx.fillStyle = paint.fill;
      ctx.beginPath();
      ctx.roundRect(box.left, box.top, box.width, box.height, radius);
      ctx.fill();
      if (!paint.line) continue;
      const line = (paint.line * box.width) / path[path.length - 1]![1].width;
      ctx.lineWidth = line;
      ctx.strokeStyle = paint.stroke;
      ctx.beginPath();
      ctx.roundRect(box.left + line / 2, box.top + line / 2, box.width - line, box.height - line, Math.max(0, radius - line / 2));
      ctx.stroke();
    }
  }
}
