import { useState } from 'react';

type AnyFn = (...args: never[]) => unknown;
interface Cell { fn: AnyFn; call: AnyFn }

/** Keeps, per key, one function that always calls the newest one given for that key. */
export class HandlerCells {
  private live = new Map<string, Cell>();
  private before = new Map<string, Cell>();

  /** A new round of drawing: a key nobody asks for in it is let go in the next one, with the render it was holding. */
  begin(): this {
    this.before = this.live;
    this.live = new Map();
    return this;
  }

  keep<F extends AnyFn | undefined>(key: string, fn: F): F {
    if (!fn) return fn;
    let cell = this.live.get(key) ?? this.before.get(key);
    if (cell) cell.fn = fn;
    else {
      const made: Cell = { fn, call: (...args) => made.fn(...args) };
      cell = made;
    }
    this.live.set(key, cell);
    return cell.call as F;
  }
}

/**
 * `useStableCallback` for a list: the handlers of a row drawn in a loop, where a
 * hook cannot go. The row is `memo`, and a function born at every render of the
 * list woke every row of it. The one given here keeps its identity and calls the
 * function of the last render, so a row may safely not be drawn again.
 */
export function useStableHandlers(): HandlerCells {
  const [cells] = useState(() => new HandlerCells());
  return cells.begin();
}
