import type { CSSProperties } from 'react';
import type { MeterWork } from '../../lib/meterReading';
import { WorkMeter } from '../Board/WorkMeter';

/**
 * TIME AGAINST ESTIMATE on a row at work (KANBAN-WORK-METER-02): a hair on its
 * lowest pixels, from the first letter of the name to the line where pills and
 * times end. It lies in the air the row already has, so the row keeps its height
 * and the name its room. Drawn inside the row's words, which give it its start.
 *
 * A row at work always has it. With no estimate it is the bare road, dotted from
 * end to end: no dot and no mark, there is nothing to stand against.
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
  if (work?.held) return null;
  return (
    <span className="row-line" data-testid="row-line" style={{ '--leads': leads } as CSSProperties}>
      {work?.clock.plan
        ? <WorkMeter size="edge" work={work} className="block" />
        : <span aria-hidden="true" data-testid="row-line-bare" className="meter-road row-line-bare" />}
    </span>
  );
}
