import type { CSSProperties } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';

/** One count of a row: its sub-agents, its cards, its pages, its servers, its questions. */
export interface RowSegment {
  id: string;
  icon: LucideIcon;
  n: number;
  /** Name and tooltip: the figure in words. */
  label: string;
  /** It waits for the person: the only one with a colour, and the last one to give way. */
  urgent?: boolean;
  /** Something of it is running: told to the tests and to a screen reader's label, never with an ink. */
  working?: boolean;
  /** A server other devices can open: told to the tests, said by the label. */
  lan?: boolean;
  onPress?: () => void;
  /** For a segment that opens something under the row. */
  expanded?: boolean;
  testId: string;
}

/** The pixels of a pill: its sides, glyph, gap, figures at the small size. */
const segmentPx = (n: number) => 28 + 6.5 * String(n).length;
/** Between two pills. */
const BETWEEN = 4;
/** Where each kind stands, from the left: the cards end the row, then the pages, then the agents, so an icon falls on one
 *  vertical down the column. */
const PLACE = ['questions', 'sound', 'outside', 'servers', 'subagents', 'pages', 'cards'];
/** Who stays the longest on a tight row: what waits for the person, then from the right. */
const STAYS = ['questions', 'sound', 'cards', 'pages', 'subagents', 'servers', 'outside'];

/** The gap before the pills, and a hair for letters wider than the average. The sign is the row's to say (`--sign-room`); the
 *  time is not here, it is the first to leave. */
const FIXED = 8 + 2;
/** A name that must stay whole is measured with its semibold self. */
const LIT_WIDTH = 1.05;
/** The letters a name keeps whatever the row has to count. */
export const NAME_LETTERS = 16;

/**
 * THE COUNTS OF A ROW, each in a round pill with its glyph: one height and one
 * type on a chat, a project and a tile. The full pill is the state's (`StateSign`).
 *
 * WHO GIVES WAY. The name keeps its first sixteen letters; the segments that do
 * not fit beside them leave whole, in the order of `STAYS`, and one always stays. No measure in JS: each segment knows the width of row it needs
 * (`--need`, from the letters and the figures), and the container's width
 * against it is a yes or a no.
 */
export function RowCounts({ segments, name, lead = 0, whole = false, quiet = false }: {
  segments: readonly RowSegment[];
  name: string;
  /** What stands before the name, in pixels. */
  lead?: number;
  /** The name of a project or a folder: a pill leaves before a letter of it does (LAYOUT-46). */
  whole?: boolean;
  /** The row is open: its rows say the same below, louder. */
  quiet?: boolean;
}) {
  const shown = segments.filter((s) => s.n > 0);
  if (shown.length === 0) return null;
  const byPlace = [...shown].sort((a, b) => PLACE.indexOf(a.id) - PLACE.indexOf(b.id));
  const staying = [...shown].sort((a, b) => Number(!!b.urgent) - Number(!!a.urgent) || STAYS.indexOf(a.id) - STAYS.indexOf(b.id));
  const letters = whole ? Math.round(name.length * LIT_WIDTH * 10) / 10 : Math.min(NAME_LETTERS, name.length);
  const upTo = (i: number) => staying.slice(0, i + 1).reduce((px, s, at) => px + segmentPx(s.n) + (at ? BETWEEN : 0), 0);
  const all = byPlace.map((s) => s.label).join(' · ');
  /** The width of row a segment needs; the one that always stays needs none. The agents outside Topics leave even when alone. */
  const need = (s: RowSegment) => {
    const i = staying.indexOf(s);
    return i === 0 && s.id !== 'outside' ? undefined : `calc(${letters} * var(--row-letter) + ${Math.ceil(lead + FIXED + upTo(i))}px + var(--sign-room) + var(--glyph-room))`;
  };
  return (
    <span className="row-counts" data-testid="row-counts" data-quiet={quiet || undefined} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {byPlace.map((s, at) => {
        const own = need(s);
        const stays = own === undefined;
        // The last pill in sight gives its place to the command (index.css): it is this one when those after it have left.
        const next = staying.find((other) => byPlace.indexOf(other) > at);
        const after = next && need(next);
        const fold = { ...(own && { '--need': own }), ...(after && { '--after': after }) } as CSSProperties;
        const Icon = s.icon;
        const Tag = s.onPress ? 'button' : 'span';
        return (
          <Tag
            key={s.id}
            {...(s.onPress ? { type: 'button' as const, onClick: s.onPress, 'aria-expanded': s.expanded, tabIndex: stays ? 0 : -1 } : {})}
            aria-label={s.label}
            // The one that stays speaks for those that may have left.
            title={stays ? all : s.label}
            data-testid={s.testId}
            data-urgent={s.urgent || undefined}
            data-signal={s.urgent ? 'needs-you' : s.working ? 'working' : undefined}
            data-lan={s.lan || undefined}
            // Which side its gap is on: always toward the pill that stays.
            data-fold={stays ? undefined : at < byPlace.indexOf(staying[0]!) ? 'before' : 'after'}
            data-after={after ? '' : undefined}
            style={fold}
            className={cn('row-count', s.onPress && 'tap-expand-y')}
          >
            <Icon size={11} aria-hidden="true" />
            <span data-count={s.n} className="cap-box">{s.n}</span>
          </Tag>
        );
      })}
    </span>
  );
}
