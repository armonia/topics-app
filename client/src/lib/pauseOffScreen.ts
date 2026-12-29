/**
 * A looping CSS animation whose element is off screen is paused: nobody sees it,
 * and it still costs a composite (or a repaint) per step.
 *
 * One watcher for the whole document instead of a hook per component: whatever
 * starts an infinite animation (a class of ours, a Tailwind `animate-*`, a
 * pseudo-element) is picked up from `animationstart`, observed, and marked
 * `data-off-screen` while it does not intersect the viewport. The CSS rule in
 * index.css does the pausing. An element inside `display: none` needs nothing:
 * it has no animation at all.
 */

const OFF_SCREEN = 'data-off-screen';

export interface OffScreenEnv {
  observer: (callback: IntersectionObserverCallback) => Pick<IntersectionObserver, 'observe' | 'unobserve' | 'disconnect'>;
  /** The `animation-iteration-count` of the element, or of one of its pseudo-elements. */
  iterations: (el: Element, pseudo: string) => string;
}

const browserEnv: OffScreenEnv = {
  observer: (callback) => new IntersectionObserver(callback),
  iterations: (el, pseudo) => getComputedStyle(el, pseudo || null).animationIterationCount,
};

/** Starts watching `doc` and returns the stop. */
export function pauseOffScreenAnimations(doc: Document, env: OffScreenEnv = browserEnv): () => void {
  const marked = new Set<Element>();
  const release = (el: Element) => {
    el.removeAttribute(OFF_SCREEN);
    marked.delete(el);
  };
  const io = env.observer((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (target.isConnected && !isIntersecting) {
        target.setAttribute(OFF_SCREEN, '');
        marked.add(target);
        continue;
      }
      // Gone: a reinserted element starts its animation again and comes back here.
      if (!target.isConnected) io.unobserve(target);
      release(target);
    }
    // An element removed while already off screen gets no entry of its own (its
    // intersection does not change): without this sweep it stays in memory.
    for (const el of marked) {
      if (el.isConnected) continue;
      io.unobserve(el);
      release(el);
    }
  });
  const watch = (el: Element, pseudo: string) => {
    if (env.iterations(el, pseudo).includes('infinite')) io.observe(el);
  };
  const onStart = (event: Event) => {
    const { target, pseudoElement } = event as AnimationEvent;
    watch(target as Element, pseudoElement);
  };
  doc.addEventListener('animationstart', onStart, true);
  // The loops that were already running when the watcher arrived.
  for (const animation of doc.getAnimations?.() ?? []) {
    const effect = animation.effect as KeyframeEffect | null;
    if (effect?.target) watch(effect.target, effect.pseudoElement ?? '');
  }
  return () => {
    doc.removeEventListener('animationstart', onStart, true);
    io.disconnect();
    for (const el of marked) el.removeAttribute(OFF_SCREEN);
    marked.clear();
  };
}
