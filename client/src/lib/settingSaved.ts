/**
 * «Something was just saved on the server»: who shows a count or a list of the
 * settings reads that source again, whichever surface wrote it.
 */
export type SavedSource = 'app' | 'notices' | 'cleanup' | 'readable';

const EVENT = 'topics:setting-saved';

export function announceSaved(source: SavedSource): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(new CustomEvent(EVENT, { detail: source }));
}

export function onSaved(listener: (source: SavedSource) => void): () => void {
  const hear = (event: Event) => listener((event as CustomEvent<SavedSource>).detail);
  window.addEventListener(EVENT, hear);
  return () => window.removeEventListener(EVENT, hear);
}
