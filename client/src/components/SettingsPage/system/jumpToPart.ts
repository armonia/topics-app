/** The address of a part of the page inside it, and the scroll that reaches it. */
export const partId = (id: string) => `settings-system-part-${id}`;

export function jumpToPart(id: string): void {
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.getElementById(partId(id))?.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
}
