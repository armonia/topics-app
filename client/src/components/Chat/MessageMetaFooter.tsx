import { useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, Copy, Timer } from 'lucide-react';
import { contextTokens, partsFromMessage } from '../../../../shared/token-cost';
import { modelMaker } from '../../../../shared/modelMaker';
import { isMeteredProvider } from '../../../../shared/provider-labels';
import { metaDetail } from './metaDetail';
import { formatDurationMs } from './toolGrouping';
import { safeNum, cacheBreakdown } from '../../lib/cacheBreakdown';
import { useT, useLocale } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { shortTokens } from '../../lib/formatTokens';
import { friendlyModelLabel } from '../../lib/modelLabel';
import { hoverRevealClass } from '../../lib/hoverReveal';
import { usageAmount } from '../../../../shared/usage-amount';
import { POPOVER_DIVIDER } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import { Menu } from '../Shared/Menu';
import { ProviderGlyph } from '../Shared/ProviderGlyph';
import { UsageAmount } from '../Shared/UsageAmount';

interface Props {
  latencyMs?: number | null;
  /** What the duration measures, when it is not the whole turn: the work done by a turn parked on a question. */
  latencyTitle?: string;
  /** Word before the duration, when the bare figure would read as something else («lavorato 8s»). */
  latencyPrefix?: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
  /** List price in cents: shown only on a metered API key, otherwise it only splits the consumption by share. */
  costCents?: number | null;
  /** Estimated points of an account's week this turn took; absent = no history can tell. */
  quotaPct?: number | null;
  /**
   * The DISJOINT shares of `promptTokens`. Absent is not 0: absent means the
   * provider did not say, 0 means measured and no cache.
   */
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  cacheCreation1hTokens?: number | null;
  model?: string | null;
  /** The engine of the chat: decides whether the cost is real money. */
  provider?: string | null;
  /** The speed of the answer, only on the session's last turn. */
  rate?: ReactNode;
  /** Only for a message with no action toolbar above it (a grouped one): elsewhere copy already lives there. */
  onCopy?: () => void;
  copied?: boolean;
  /** `inline`: the items of the row `MessageBubble` opens under a finished message. `block`: a row of its own, for a turn parked on a question. */
  variant?: 'block' | 'inline';
}

const ITEM = 'flex flex-shrink-0 items-center gap-1';
/** The `Button` primitive inside a 14px line of text: its own box would make the row taller. */
const FLAT = 'tap-expand !h-3.5 !rounded-xs !p-0 !font-normal !text-inherit hover:!bg-transparent hover:!text-app-text';

/**
 * The figures of a turn. At rest, few things with an icon: how long, whose
 * model, how much. The rest fades in on hover or focus in room it already had,
 * so nothing moves; a click opens the whole account.
 */
export function MessageMetaFooter({ latencyMs, latencyTitle, latencyPrefix, promptTokens, completionTokens, costCents, quotaPct, cacheReadTokens, cacheCreationTokens, cacheCreation1hTokens, model, provider, rate, onCopy, copied, variant = 'block' }: Props) {
  const tr = useT();
  const locale = useLocale();
  const { hasHover } = useMobile();
  const [open, setOpen] = useState(false);
  const figuresRef = useRef<HTMLSpanElement>(null);

  const prompt = safeNum(promptTokens);
  const completion = safeNum(completionTokens);
  const bd = cacheBreakdown({ promptTokens, cacheReadTokens, cacheCreationTokens, cacheCreation1hTokens });
  const tokens = contextTokens(partsFromMessage({ usagePromptTokens: prompt, usageCompletionTokens: completion, cacheReadTokens: bd.read }));
  const figures = { quotaPct, costCents, tokens, metered: isMeteredProvider(provider) };
  const amount = usageAmount(figures, locale, tr);
  const latency = safeNum(latencyMs);
  if (latency <= 0 && !amount) return null;

  const duration = latency > 0 ? formatDurationMs(latency, locale) : '';
  const modelName = model ? friendlyModelLabel(model) : '';
  const maker = model ? modelMaker(model, { name: provider ?? '' }).id : provider ?? '';
  const reveal = open ? 'opacity-100' : hoverRevealClass(hasHover, 'message');
  const toggle = () => setOpen((v) => !v);

  const detail = metaDetail({ promptTokens, completionTokens, costCents, cacheReadTokens, cacheCreationTokens, cacheCreation1hTokens, model }, duration, locale, tr);

  return (
    <div
      data-testid="message-meta-footer"
      data-variant={variant}
      className={variant === 'inline' ? 'contents' : 'group mt-2 flex h-3.5 w-full items-center gap-x-3 whitespace-nowrap text-mini leading-3.5 text-app-text-muted'}
    >
      <span ref={figuresRef} className="flex flex-shrink-0">
        <Button variant="ghost" size="sm" testId="message-figures" expanded={open} onClick={toggle} className={`${FLAT} !gap-3`}>
          {duration && (
            <span className={ITEM} data-testid="message-duration" title={latencyTitle ?? tr('chat.meta.turnDurationTitle')}>
              <Timer size={11} aria-hidden="true" />
              {latencyPrefix ? `${latencyPrefix} ${duration}` : duration}
            </span>
          )}
          {amount && (
            <span className={ITEM} title={modelName || undefined}>
              <ProviderGlyph provider={maker} size={11} className="" />
              <UsageAmount {...figures} testId="message-usage" />
            </span>
          )}
        </Button>
      </span>
      {hasHover && (
        // One line high: an item that does not fit wraps out of sight whole, instead of being cut.
        <span data-testid="message-meta-extras" className={`flex h-3.5 min-w-0 flex-wrap items-center gap-x-3 overflow-hidden ${reveal}`}>
          {modelName && <span className={ITEM} data-testid="message-model">{modelName}</span>}
          {prompt > 0 && (
            <span className={ITEM} data-testid="message-token-split"><ArrowDown size={11} aria-hidden="true" />{tr('chat.meta.read', { n: shortTokens(prompt, locale) })}</span>
          )}
          {completion > 0 && (
            <span className={ITEM} data-testid="message-token-out"><ArrowUp size={11} aria-hidden="true" />{tr('chat.meta.produced', { n: shortTokens(completion, locale) })}</span>
          )}
          {rate}
        </span>
      )}
      {onCopy && (
        // On a phone there is no hover to reveal it, and nothing else copies this message.
        <Button variant="ghost" size="sm" testId="message-meta-copy" onClick={onCopy} title={tr('chat.message.copy')} className={`${FLAT} ${hasHover ? reveal : ''}`}>
          {copied ? <Check size={11} className="text-emerald-500" /> : <Copy size={11} />}
          <span className="sr-only">{tr('chat.message.copyAria')}</span>
        </Button>
      )}
      <Menu open={open} anchorRef={figuresRef} onClose={() => setOpen(false)} role="dialog" minWidth={280} maxWidth={320} ariaLabel={tr('chat.meta.detail')} testId="message-meta-detail">
        <div className="px-3 py-1.5 text-compact text-app-text">
          {amount && (
            <>
              <UsageAmount {...figures} testId="message-detail-usage" className="text-prose font-medium" />
              <p className="mt-0.5 whitespace-normal text-mini text-app-text-secondary">{tr(`chat.meta.why.${amount.unit}`)}</p>
              <div className={POPOVER_DIVIDER} />
            </>
          )}
          <ul className="space-y-1">
            {detail.map((d) => (
              <li key={d.label} className="flex justify-between gap-4">
                <span className={d.part ? 'pl-3 text-app-text-muted' : 'text-app-text-secondary'}>{d.label}</span>
                <span className="text-right tabular-nums">{d.value}</span>
              </li>
            ))}
          </ul>
        </div>
      </Menu>
    </div>
  );
}
