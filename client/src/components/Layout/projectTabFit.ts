/**
 * The arithmetic of the numbers beside a project tab's name (LAYOUT-TABS-02):
 * what each one takes, and which fit the room the bar has left over once every
 * name is whole. Apart from the bar so it can be checked without mounting it.
 */
export type ProjectTabKind = 'git' | 'processes' | 'files' | 'budget';

/** Left to right on the tab. */
export const PROJECT_TAB_ORDER: readonly ProjectTabKind[] = ['git', 'processes', 'files', 'budget'];

/** Who gets room first; the last of the list is the first to leave. */
const PRIORITY: readonly ProjectTabKind[] = ['budget', 'git', 'processes', 'files'];

export interface ProjectTabWant {
  kind: ProjectTabKind;
  /** Px this number adds to the tab, the gap before it included. */
  px: number;
}

/** Width of one number at `text-mini`, rounded up: the name must never pay for an underestimate. */
export function projectTabWantPx(kind: ProjectTabKind, text: string): number {
  const glyphs = Array.from(text).reduce((sum, ch) => sum + (ch === '%' ? 10 : ch === '/' || ch === '.' ? 5 : 7), 0);
  // 10px of icon and 2px from its number (the budget has no icon), the 8px gap
  // before it, and 2px of slack: the drawn text runs a little over the glyphs.
  return glyphs + (kind === 'budget' ? 0 : 12) + 8 + 2;
}

/** The numbers of one tab that fit `roomPx`, by priority, stopping at the first that does not. */
export function fitProjectTab(wants: readonly ProjectTabWant[], roomPx: number): ProjectTabKind[] {
  const taken: ProjectTabKind[] = [];
  let left = roomPx;
  for (const kind of PRIORITY) {
    const want = wants.find((w) => w.kind === kind);
    if (!want) continue;
    if (want.px > left) break;
    left -= want.px;
    taken.push(kind);
  }
  return PROJECT_TAB_ORDER.filter((kind) => taken.includes(kind));
}

/**
 * Splits the bar's leftover among its project tabs: every tab gets its most
 * important number before any gets its second. Returns the px each one grows.
 */
export function shareLeftover(leftoverPx: number, wants: ReadonlyMap<string, readonly ProjectTabWant[]>): Map<string, number> {
  const extra = new Map<string, number>();
  const full = new Set<string>();
  let left = leftoverPx;
  for (const kind of PRIORITY) {
    for (const [id, list] of wants) {
      const want = list.find((w) => w.kind === kind);
      if (!want || full.has(id)) continue;
      if (want.px > left) { full.add(id); continue; }
      left -= want.px;
      extra.set(id, (extra.get(id) ?? 0) + want.px);
    }
  }
  return extra;
}
