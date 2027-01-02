import type { CSSProperties } from 'react';
import type { MeterWork } from '../../lib/meterReading';
import { WorkMeter } from '../Board/WorkMeter';

/**
 * TIME AGAINST ESTIMATE on a row at work (KANBAN-WORK-METER-02): a hair on its
 * lowest pixels, from the first letter of the name to the line where pills and
 * times end. It lies in the air the row already has, so the row keeps its height
 * and the name its room. Drawn inside the row's words, which give it its start.
 *
 * Nothing without an estimate: a dotted line with no dot and no mark measures
 * nothing, and read as a stray underline of the tab (reported 02/01). The moving
 * sign by the name and the time already say that the row works.
 *
 * Nothing on work held for a reason: a wait is said in words, never by a line
 * alone. Never on a coloured row: that one has its second line of words there,
 * and a line would read as a second border.
 */
export function RowLine({ work, leads }: {
  work: MeterWork | null;
  /** How many columns (arrow, mark) stand before the name. */
  leads: number;
}) {
  if (!work?.clock.plan || work.held) return null;
  return (
    <span className="row-line" data-testid="row-line" style={{ '--leads': leads } as CSSProperties}>
      <WorkMeter size="edge" work={work} className="block" />
    </span>
  );
}
