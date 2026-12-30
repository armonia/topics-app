/**
 * What a card downloads for itself waits for the cards to land: an answer that
 * arrives mid-flight draws the card again under its copy, and the flight stops
 * for a frame or two. With nothing flying it runs at once.
 */
const waiting = new Set<() => void>();
let flying = false;

export function setFlying(on: boolean): void {
  flying = on;
  if (on) return;
  const all = [...waiting];
  waiting.clear();
  for (const run of all) run();
}

/** Runs `job` now, or as soon as the cards have landed. The answer cancels it. */
export function afterFlight(job: () => void): () => void {
  if (!flying) { job(); return () => {}; }
  waiting.add(job);
  return () => { waiting.delete(job); };
}
