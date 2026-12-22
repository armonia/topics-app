import { memo, useCallback, useSyncExternalStore } from 'react';
import { useT, useLocale } from '../../hooks/useT';
import { getStreamTokenRate, subscribeStreamTokenRate } from '../../state/streamTokenRate';

/**
 * One item of the turn's meta row, next to the timer, the tokens and the cost,
 * with its own leading `·`. That is where it was asked to live (23/09): under
 * the composer it was a number about the ANSWER sitting where you write the
 * next question.
 */
interface StreamTokenRateIndicatorProps {
  sessionKey: string;
}

function formatRate(rate: number, locale: string): string {
  return rate.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function StreamTokenRateIndicatorComponent({ sessionKey }: StreamTokenRateIndicatorProps) {
  const tr = useT();
  const locale = useLocale();
  const subscribe = useCallback(
    (listener: () => void) => subscribeStreamTokenRate(sessionKey, listener),
    [sessionKey],
  );
  const getSnapshot = useCallback(() => getStreamTokenRate(sessionKey), [sessionKey]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (snapshot.mode === 'hidden' || snapshot.tokensPerSecond == null) return null;
  // The chat's running turn shows its numbers without hovering (CHAT-LIVEBAR-01): a
  // "0.0 tok/s" while the model thinks or a tool works reads as a fault, so it is not drawn.
  if (snapshot.tokensPerSecond < 0.05) return null;

  const rate = formatRate(snapshot.tokensPerSecond, locale);
  const seconds = (snapshot.elapsedMs / 1_000).toLocaleString(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const actual = snapshot.mode === 'actual';
  const title = actual
    ? tr('chat.tokenRate.actualTitle', {
        tokens: snapshot.actualTokens ?? 0,
        seconds,
        estimated: snapshot.estimatedTokens,
        difference: snapshot.differencePercent ?? 0,
      })
    : tr(snapshot.streaming ? 'chat.tokenRate.estimatedTitle' : 'chat.tokenRate.finalEstimateTitle');

  return (
    <span
      data-testid="stream-token-rate"
      data-rate-source={actual ? 'usage' : 'text-estimate'}
      data-streaming={snapshot.streaming ? 'true' : 'false'}
      className={`relative flex-shrink-0 whitespace-nowrap text-mini tabular-nums ${
        actual ? 'text-emerald-600 dark:text-emerald-400' : 'text-app-text-muted'
      }`}
      title={title}
      aria-label={tr(actual ? 'chat.tokenRate.actualAria' : 'chat.tokenRate.estimatedAria', { rate })}
    >
      <span data-testid="meta-separator" aria-hidden="true" className="absolute right-full w-3 text-center">·</span>
      {actual ? `${rate} tok/s` : `≈ ${rate} tok/s`}
    </span>
  );
}

export const StreamTokenRateIndicator = memo(StreamTokenRateIndicatorComponent);
