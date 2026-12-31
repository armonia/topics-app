import type { KeyboardEvent } from 'react';

/** Arrows move the choice and the focus together, as in any radio group; without `choose`, the focus alone. */
export function walkRadios(e: KeyboardEvent<HTMLDivElement>, choose = true) {
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  const radios = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])')];
  const at = radios.findIndex((r) => r === e.target);
  if (at < 0) return;
  e.preventDefault();
  const next = radios[(at + step + radios.length) % radios.length];
  next.focus();
  if (choose) next.click();
}
