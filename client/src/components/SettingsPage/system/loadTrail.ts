/**
 * The recent processor and memory figures, kept while somebody is looking: the
 * server keeps no history of them. Held by the module, so leaving the section
 * and coming back does not start the curve over.
 */
import { useEffect, useState } from 'react';

const KEPT = 40;
const trails: Record<'cpu' | 'memory', number[]> = { cpu: [], memory: [] };

/** Adds `value` once per `sample` and returns the curve. */
export function useTrail(name: keyof typeof trails, value: number | null, sample: string | undefined): number[] {
  const [trail, setTrail] = useState(() => trails[name]);
  useEffect(() => {
    if (value === null || !sample) return;
    trails[name] = [...trails[name], value].slice(-KEPT);
    setTrail(trails[name]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one point per sample, not one per smoothing step
  }, [name, sample, value === null]);
  return trail;
}
