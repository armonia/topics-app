import { useCallback } from 'react';
import { useRefMirror } from './useRefMirror';

/**
 * A function of one identity that calls the one of the last render.
 *
 * A function born in a component keeps that render alive (its props, its state)
 * for as long as anything holds it, and a memoized callback holding one from an
 * earlier render holding another is a chain that only grows. This one is made
 * here: it holds a ref and nothing of the caller's render.
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRefMirror(fn);
  return useCallback((...args: A) => latest.current(...args), [latest]);
}
