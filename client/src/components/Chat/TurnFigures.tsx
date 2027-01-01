/** The figures of the panel over the field: how long, and how much. Quiet, and the clock redraws itself alone. */
import { useEffect, useState } from 'react';
import { costTokens, partsFromMessage } from '../../../../shared/token-cost';
import { isMeteredProvider } from '../../../../shared/provider-labels';
import { useT } from '../../hooks/useT';
import { cacheBreakdown } from '../../lib/cacheBreakdown';
import { formatTokens } from '../../lib/formatTokens';
import { formatTurnElapsed, turnClock } from '../../state/turnClock';
import { startVisibleInterval } from '../../state/documentVisibility';
import type { ChatMessage } from '../../types';
import { UsageAmount } from '../Shared/UsageAmount';
import type { TurnPulse } from './useTurnPulse';

const QUIET = 'shrink-0 whitespace-nowrap tabular-nums text-app-text-secondary';

function useSecond(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => startVisibleInterval(() => setNow(Date.now()), 1000), []);
  return now;
}

/** How long the turn has worked. Stopped on a question it shows nothing: a number beside a request reads as a countdown. */
export function TurnTime({ since, asks }: { since: number | undefined; asks: boolean }) {
  const now = useSecond();
  const [waited, setWaited] = useState<{ since: number | undefined; from: number | null; ms: number }>({ since, from: asks ? now : null, ms: 0 });
  // The person's time is not the agent's: what the question stood open for is taken off.
  if (waited.since !== since) setWaited({ since, from: asks ? now : null, ms: 0 });
  else if (asks && waited.from === null) setWaited({ ...waited, from: now });
  else if (!asks && waited.from !== null) setWaited({ since, from: null, ms: waited.ms + Math.max(0, now - waited.from) });
  if (asks || since === undefined) return null;
  const clock = turnClock({ elapsedMs: Math.max(0, now - since), waitedMs: waited.ms, waitingMs: null });
  return <span data-testid="turn-timer" data-clock={clock.totalWaitedMs > 0 ? 'worked' : 'total'} title={clock.title} className={QUIET}>{formatTurnElapsed(clock.primaryMs)}</span>;
}

/** Tokens and share of the week. How they add up is in the tooltip: calls, context, what was read again. */
export function TurnUsage({ live, pulse, provider }: { live: ChatMessage; pulse: TurnPulse; provider?: string | null }) {
  const tr = useT();
  const usage = {
    promptTokens: live.usagePromptTokens, cacheReadTokens: live.cacheReadTokens,
    cacheCreationTokens: live.cacheCreationTokens, cacheCreation1hTokens: live.cacheCreation1hTokens,
  };
  const tokens = costTokens(partsFromMessage({ usagePromptTokens: live.usagePromptTokens, usageCompletionTokens: live.usageCompletionTokens, cacheReadTokens: live.cacheReadTokens }));
  const read = cacheBreakdown(usage);
  const why = [
    ...(pulse.calls && pulse.context ? [tr('turn.multiplier', { calls: pulse.calls, ctx: formatTokens(pulse.context), total: formatTokens(pulse.calls * pulse.context), unit: tr(pulse.calls === 1 ? 'turn.call' : 'turn.calls') })] : []),
    ...(read.known ? [tr('turn.cacheSplit', { read: read.read.toLocaleString(), fresh: read.newTokens.toLocaleString() })] : []),
  ].join('\n\n');
  return (
    <span data-testid="turn-figures" title={why || undefined} data-calls={pulse.calls || undefined} data-context={pulse.context || undefined} className={`${QUIET} flex items-center gap-2 @max-lg:hidden`}>
      {tokens > 0 && <span data-testid="turn-usage">{formatTokens(tokens)} token</span>}
      <UsageAmount quotaPct={live.quotaPct} costCents={live.costCents} metered={isMeteredProvider(provider)} testId="turn-consumption" />
    </span>
  );
}
