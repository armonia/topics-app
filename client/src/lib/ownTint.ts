/**
 * THE COLOUR A FOLDER, A PROJECT OR AN OPEN CHAT HAS OF ITS OWN when nobody picked one: from its id and from nothing else.
 *
 * It never looks at what is around it. One learns «the green one is Prodotti»: a colour that moved when a row was added, moved
 * or archived would say the wrong name. Two alike side by side happen, and are the price.
 *
 * Far from the colours of a row's states (amber, red, blue: 30 degrees or more), and pale on the ground: a state stays the
 * loudest thing in the column.
 */

/** Never reorder nor add: every row would change colour. The six that, as pale as they are drawn, stand farthest from each other. */
export const OWN_TINTS = ['#a3e635', '#65a30d', '#10b981', '#8b5cf6', '#c026d3', '#ec4899'] as const;

/** FNV-1a, read from its high bits: the low ones follow the last letters only. */
export function ownTint(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193) >>> 0;
  return OWN_TINTS[(h >>> 16) % OWN_TINTS.length]!;
}
