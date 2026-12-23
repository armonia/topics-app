import { Languages } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { ContentBlock } from '../../types';
import { applyReasoningTranslations, toggleReasoningOriginal, useReasoningTranslationsVersion, useShowReasoningOriginal } from '../../state/reasoningTranslations';

/** The reasoning a message carries, from its blocks or from the flat field. */
export function reasoningTextsOf(message: { thinking?: string | null; blocks?: readonly ContentBlock[] | null }): string[] {
  const fromBlocks = (message.blocks ?? []).flatMap((b) => (b.kind === 'thinking' ? [b.text] : []));
  if (fromBlocks.length) return fromBlocks;
  return message.thinking ? [message.thinking] : [];
}

/**
 * «Original», in the menu of a message whose reasoning is shown translated
 * (THINK-07). Draws nothing when no sentence of it was translated.
 */
export function ReasoningOriginalButton({ messageId, texts, className }: {
  messageId: string;
  /** The reasoning blocks of the message. */
  texts: readonly string[];
  className: string;
}) {
  const tr = useT();
  useReasoningTranslationsVersion();
  const showOriginal = useShowReasoningOriginal(messageId);
  if (!texts.some((t) => applyReasoningTranslations(t).count > 0)) return null;
  const label = showOriginal ? tr('reasoning.showTranslatedTitle') : tr('reasoning.showOriginalTitle');
  return (
    <button type="button" data-testid="reasoning-original-toggle" aria-pressed={showOriginal} aria-label={label} title={label} onClick={() => toggleReasoningOriginal(messageId)} className={className}>
      <Languages size={14} />
    </button>
  );
}
