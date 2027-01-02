/**
 * Since when the field over the page is on screen (NEWTAB-ARC-06). Its key is a
 * toggle, and a toggle that looked at the intention alone closed a field nobody
 * had seen yet: a second ⌘K, pressed because nothing had come, undid the first.
 */
let seenAt = Infinity;

/** To call once the field is mounted: it counts from the frame that drew it. */
export function fieldDrawn(): () => void {
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame((now) => { seenAt = now; });
  });
  return () => { cancelAnimationFrame(frame); seenAt = Infinity; };
}

/** Whether a key pressed at `at` (`event.timeStamp`) was pressed with the field in view. */
export const fieldInView = (at: number): boolean => at >= seenAt;
