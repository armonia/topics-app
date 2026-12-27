/**
 * The chat width as a scale: 600 to 1300 px in steps of 20, and one step past
 * the widest is «Full» (stored as `0`, no ceiling). Full is the widest a column
 * can be, so it sits at the top end, where «+» leads.
 */
export const WIDTH_MIN = 600;
export const WIDTH_MAX = 1300;
export const WIDTH_STEP = 20;
export const WIDTH_FULL = WIDTH_MAX + WIDTH_STEP;

export function widthToStep(chatMaxWidth: number): number {
  if (chatMaxWidth <= 0) return WIDTH_FULL;
  return Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, chatMaxWidth));
}

export function stepToWidth(step: number): number {
  return step > WIDTH_MAX ? 0 : step;
}
