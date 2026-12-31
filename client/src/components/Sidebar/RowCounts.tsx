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
/** What a row spends besides name and pills: its sides, the two gaps and the sign. The time is not here: it is the first to leave. */
const FIXED = 16 + 8 + 8 + 22;
/** The letters a name keeps whatever the row has to count. */
export const NAME_LETTERS = 16;

/**
 * THE COUNTS OF A ROW, each in a round pill with its glyph: one height and one
 * type on a chat, a project and a tile. The full pill is the state's (`StateSign`).
 *
 * WHO GIVES WAY. The name keeps its first sixteen letters; the segments that do
 * not fit beside them leave whole, the least urgent first, and the first one
 * always stays. No measure in JS: each segment knows the width of row it needs
 * (`--need`, from the letters and the figures), and the container's width
 * against it is a yes or a no.
 */
export function RowCounts({ segments, name, lead = 0 }: { segments: readonly RowSegment[]; name: string; /** What stands before the name, in pixels. */ lead?: number }) {
  const shown = segments.filter((s) => s.n > 0);
  if (shown.length === 0) return null;
  const ordered = [...shown].sort((a, b) => Number(!!b.urgent) - Number(!!a.urgent));
  const letters = Math.min(NAME_LETTERS, name.length);
  const upTo = (i: number) => ordered.slice(0, i + 1).reduce((px, s, at) => px + segmentPx(s.n) + (at ? BETWEEN : 0), 0);
  const all = ordered.map((s) => s.label).join(' · ');
  return (
    <span className="row-counts" data-testid="row-counts" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {ordered.map((s, i) => {
        const fold = i === 0 ? undefined : { '--need': `calc(${letters} * var(--row-letter) + ${Math.ceil(lead + FIXED + upTo(i))}px)` } as CSSProperties;
        const Icon = s.icon;
        const Tag = s.onPress ? 'button' : 'span';
        return (
          <Tag
            key={s.id}
            {...(s.onPress ? { type: 'button' as const, onClick: s.onPress, 'aria-expanded': s.expanded, tabIndex: i === 0 ? 0 : -1 } : {})}
            aria-label={s.label}
            // The first one speaks for those that may have left.
            title={i === 0 ? all : s.label}
            data-testid={s.testId}
            data-urgent={s.urgent || undefined}
            data-signal={s.urgent ? 'needs-you' : s.working ? 'working' : undefined}
            data-lan={s.lan || undefined}
            data-fold={i === 0 ? undefined : ''}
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
