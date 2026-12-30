/** How many of a row's items are shown whole; the rest go behind one button that also needs its room. Pure (fittingItems.test.ts). */
export function fittingItems(widths: readonly number[], room: number, more: number, gap: number): number {
  const all = widths.reduce((sum, w) => sum + w + gap, -gap);
  if (all <= room) return widths.length;
  let left = room - more, n = 0;
  while (n < widths.length && widths[n]! + gap <= left) left -= widths[n++]! + gap;
  return n;
}
