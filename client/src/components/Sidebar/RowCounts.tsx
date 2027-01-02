import type { CSSProperties } from 'react';
import { Globe, type LucideIcon } from 'lucide-react';
import { FACT_SIGNALS } from '../../lib/rowState';
import { cn } from '../../lib/utils';
import { useAnyPageInUse } from '../../state/unattendedPages';
import { GlobeInUse } from '../Shared/GlobeInUse';

/** One count of a row: its sub-agents, its cards, its pages, its servers, its questions. */
export interface RowSegment {
  id: string;
  icon: LucideIcon;
  n: number;
  /** A board's: of the `n` cards, those that wait for the person and those at work, said in place of the total. */
  split?: { waiting: number; working: number };
  /** Name and tooltip: the figure in words. */
  label: string;
  /** It waits for the person: the only one with a colour, and the last one to give way. */
  urgent?: boolean;
  /** Something of it is running: told to the tests and to a screen reader's label, never with an ink. */
  working?: boolean;
  /** Its glyph alone, never a figure. */
  bare?: boolean;
  /** An agent drives one of its pages: the globe turns. */
  moves?: boolean;
  /** The pages it counts, for a parent: its globe asks for them by itself. */
  pageIds?: readonly string[];
  /** A server other devices can open: told to the tests, said by the label. */
  lan?: boolean;
  onPress?: () => void;
  /** For a segment that opens something under the row. */
  expanded?: boolean;
  testId: string;
}

/** The globe of a parent's pages, that turns while an agent drives one of them. */
function PagesGlyph({ ids }: { ids: readonly string[] }) {
  return useAnyPageInUse(ids) ? <GlobeInUse /> : <Globe size={11} aria-hidden="true" />;
}

/** What a pill writes: the states of its cards when it has any, the most urgent first, else how many there are. */
function figuresOf({ n, split }: RowSegment): { n: number; kind?: 'wait' | 'working' }[] {
  const states = split ? [{ n: split.waiting, kind: 'wait' as const }, { n: split.working, kind: 'working' as const }].filter((f) => f.n > 0) : [];
  return states.length > 0 ? states : [{ n }];
}
/** Before a second figure: the hair and its two sides. */
const HAIR = 9;
const digitsPx = (n: number) => 6.5 * String(n).length;
/** The pixels of a pill: its sides, glyph, gap, and its first figure at the small size. */
const segmentPx = (s: RowSegment, terse = false) => (s.bare || (terse && !s.urgent) ? 25 : 28 + digitsPx(figuresOf(s)[0]!.n));
/** What the figures of a terse row add: they leave before any pill does. */
const figuresPx = (s: RowSegment) => (s.bare || s.urgent ? 0 : 3 + digitsPx(figuresOf(s)[0]!.n));
/** Those of the second figure: it leaves by itself, before the pills beside it. */
const morePx = (s: RowSegment) => figuresOf(s).slice(1).reduce((px, f) => px + HAIR + digitsPx(f.n), 0);
/** Between two pills. */
const BETWEEN = 4;
/** Where each kind stands, from the left: the cards end the row, then the pages, then the agents, so an icon falls on one
 *  vertical down the column. */
const PLACE = ['questions', 'sound', 'outside', 'servers', 'subagents', 'pages', 'page-in-use', 'cards'];
/** Who stays the longest on a tight row. The second figure of the cards leaves after those in `FIRST_OUT` and before all the others. */
const STAYS = ['questions', 'page-in-use', 'sound', 'cards', 'subagents', 'pages', 'servers', 'outside'];
const FIRST_OUT = ['servers', 'outside'];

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
 * not fit beside them leave whole, in the order of `STAYS`, and one always stays, unless who works needs its room. No measure in JS: each segment knows the width of row it needs
 * (`--need`, from the letters and the figures), and the container's width
 * against it is a yes or a no.
 */
export function RowCounts({ segments, name, lead = 0, whole = false, quiet = false, yields = false, terse = false }: {
  segments: readonly RowSegment[];
  name: string;
  /** What stands before the name, in pixels. */
  lead?: number;
  /** The name of a project or a folder: a pill leaves before a letter of it does (LAYOUT-46). */
  whole?: boolean;
  /** The row is open: its rows say the same below, louder. */
  quiet?: boolean;
  /** The row says a state and how many work: neither leaves, so where nothing waits for the person the last pill may. */
  yields?: boolean;
  /** The row asks, broke or is new: what does not wait for the person gives its figure first, then its place. */
  terse?: boolean;
}) {
  const shown = segments.filter((s) => s.n > 0);
  if (shown.length === 0) return null;
  const byPlace = [...shown].sort((a, b) => PLACE.indexOf(a.id) - PLACE.indexOf(b.id));
  const staying = [...shown].sort((a, b) => Number(!!b.urgent) - Number(!!a.urgent) || STAYS.indexOf(a.id) - STAYS.indexOf(b.id));
  const letters = whole ? Math.round(name.length * LIT_WIDTH * 10) / 10 : Math.min(NAME_LETTERS, name.length);
  const upTo = (i: number) => staying.slice(0, i + 1).reduce((px, s, at) => px + segmentPx(s, terse) + (at ? BETWEEN : 0), 0);
  const figures = terse ? staying.reduce((px, s) => px + figuresPx(s), 0) : 0;
  const more = staying.reduce((px, s) => px + morePx(s), 0);
  const calm = staying.filter((s) => !FIRST_OUT.includes(s.id)).length - 1;
  const all = byPlace.map((s) => s.label).join(' · ');
  /** The width of row a segment needs; the one that always stays needs none. The agents outside Topics leave even when alone. */
  const room = (px: number) => `calc(${letters} * var(--row-letter) + ${Math.ceil(lead + FIXED + px)}px + var(--sign-room) + var(--glyph-room) + var(--lane-room))`;
  const need = (s: RowSegment) => {
    const i = staying.indexOf(s);
    if (i === 0 && s.id !== 'outside' && (s.urgent || !yields)) return undefined;
    return room(upTo(i) + (FIRST_OUT.includes(s.id) ? more : 0));
  };
  return (
    <span className="row-counts" data-testid="row-counts" data-quiet={quiet || undefined} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {byPlace.map((s, at) => {
        const own = need(s);
        const stays = own === undefined;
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
            data-total={s.n}
            data-urgent={s.urgent || undefined}
            data-signal={s.urgent ? 'needs-you' : s.working ? 'working' : undefined}
            data-lan={s.lan || undefined}
            // Which side its gap is on: always toward the pill that stays.
            data-fold={stays ? undefined : at < byPlace.indexOf(staying[0]!) ? 'before' : 'after'}
            style={{ '--need': own } as CSSProperties}
            className={cn('row-count', s.onPress && 'tap-expand-y')}
          >
            {s.moves ? <GlobeInUse /> : s.pageIds ? <PagesGlyph ids={s.pageIds} /> : <Icon size={11} aria-hidden="true" />}
            <span className="row-figures">
              {!s.bare && figuresOf(s).map((f, second) => {
                const figure = <span key={f.kind ?? 'all'} data-count={f.n} data-kind={f.kind} className={cn('cap-box', f.kind && FACT_SIGNALS[f.kind === 'wait' ? 'needs-you' : f.kind].figure)}>{f.n}</span>;
                if (terse && !s.urgent && !second) return <span key="figure" className="row-figure-first" style={{ '--need': room(upTo(staying.length - 1) + figures + more) } as CSSProperties}>{figure}</span>;
                return second ? <span key="more" className="row-figure-more" style={{ '--need': room(upTo(calm) + more) } as CSSProperties}>{figure}</span> : figure;
              })}
            </span>
          </Tag>
        );
      })}
    </span>
  );
}
