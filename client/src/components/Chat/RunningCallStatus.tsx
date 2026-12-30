/**
 * What the open card of a call still working says in words when it is not a
 * command (CHAT-TOOL-20): how much of a page has arrived, or that no answer has
 * come yet. For how long is on the row, once. A tool that says how it goes says
 * it in its own words, in the same place.
 */
import { useLocale, useT } from '../../hooks/useT';
import { formatBytes } from './clampBody';
import '../../lib/i18n-live-words';

export function RunningCallStatus({ received }: { received?: number }) {
  const tr = useT();
  const locale = useLocale();
  return (
    <div data-testid="call-running-status" className="mt-1 text-mini text-app-text-muted tabular-nums">
      {received === undefined ? tr('tool.call.noAnswer') : tr('tool.call.received', { size: formatBytes(received, locale) })}
    </div>
  );
}
