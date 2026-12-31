/**
 * THE COLOUR A FOLDER, A PROJECT OR AN OPEN CHAT HAS OF ITS OWN when nobody picked one: from its id, so it is the same on
 * every device and in every order. A picked colour always wins.
 *
 * Far from the colours of a row's states (amber, red, blue: 30 degrees or more), and pale on the ground: a state stays the
 * loudest thing in the column.
 */
import { hueOf } from './islandTint';

/** Four, so pale that a fifth between two of them read as one of the two. Between a neighbour on each side and the box around, one is always left. */
export const OWN_TINTS = ['#84cc16', '#10b981', '#8b5cf6', '#d946ef'] as const;

export interface Tintable {
  id: string;
  /** Picked by the person: kept, and its neighbours stay off it. */
  picked?: string | null;
  kids?: readonly Tintable[];
}

/** FNV-1a: ids that differ by one letter start from different colours. */
function hash(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** The same colour to the eye. */
function alike(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const [x, y] = [hueOf(a), hueOf(b)];
  if (x === null || y === null) return x === y;
  const apart = Math.abs(x - y);
  return Math.min(apart, 360 - apart) < 25;
}

/** The colours in the order this id wants them. */
const wishes = (id: string): string[] => OWN_TINTS.map((_, i) => OWN_TINTS[(hash(id) + i) % OWN_TINTS.length]!);

/**
 * One colour each, in the order the rows are drawn. In a box every row takes its first wish nobody there has, asked in the
 * order of the ids: moving a row changes nothing. Only where a box holds more rows than there are colours can two alike
 * meet, and then the second takes its next wish. Nobody has the colour of the box around it.
 */
export function ownTints(roots: readonly Tintable[]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rows: readonly Tintable[], around: string | null) => {
    const first = new Map<string, string>();
    const uses = (color: string) => rows.filter((r) => alike(r.picked ?? first.get(r.id), color)).length;
    for (const row of rows.filter((r) => !r.picked).sort((a, b) => hash(a.id) - hash(b.id) || (a.id < b.id ? -1 : 1))) {
      const free = wishes(row.id).filter((c) => !alike(c, around));
      first.set(row.id, free.reduce((best, c) => (uses(c) < uses(best) ? c : best)));
    }
    let before: string | null = null;
    rows.forEach((row, i) => {
      const next = rows[i + 1];
      const after = next && (next.picked ?? first.get(next.id));
      let mine = row.picked ?? first.get(row.id)!;
      if (!row.picked && (alike(mine, before) || alike(mine, next?.picked))) {
        const free = wishes(row.id).filter((c) => !alike(c, before) && !alike(c, around));
        mine = free.find((c) => !alike(c, after)) ?? free[0] ?? mine;
      }
      out.set(row.id, mine);
      before = mine;
      if (row.kids?.length) walk(row.kids, mine);
    });
  };
  walk(roots, null);
  return out;
}
