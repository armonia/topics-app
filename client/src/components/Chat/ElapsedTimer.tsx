import { useEffect, useState } from 'react';
import { startVisibleInterval } from '../../state/documentVisibility';
import { formatTurnElapsed } from '../../state/turnClock';

/**
 * Live elapsed readout for a call that hasn't settled — ticks every second
 * from `since`. The "hot" signal that time is really passing inside this
 * tool. Hidden for the first ~second so instant tools don't blink a "0.9s"
 * in and out.
 *
 * It also runs while the tool is `waiting_for_input`: there the clock is
 * measuring the HUMAN, and that number is the most useful thing in the row
 * ("this agent has been blocked on me for 4m"). `tone` recolours it so the
 * two readings aren't confused.
 */
export function ElapsedTimer({ since, tone, title }: { since: number; tone?: string; title?: string }) {
  // Elapsed lives in state and is advanced by the interval — render stays
  // pure (no Date.now() during render, react-hooks/purity).
  const [ms, setMs] = useState(0);
  useEffect(() => {
    const update = () => setMs(Date.now() - since);
    update();
    return startVisibleInterval(update, 1000);
  }, [since]);
  if (ms < 1000) return null;
  return (
    <span
      className={`text-mini tabular-nums ${tone ?? 'text-app-text-muted'}`}
      data-testid="tool-elapsed"
      title={title}
    >
      {formatTurnElapsed(ms)}
    </span>
  );
}
