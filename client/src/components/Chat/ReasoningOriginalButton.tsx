import { Languages } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { applyReasoningTranslations, toggleReasoningOriginal, useReasoningTranslationsVersion, useShowReasoningOriginal } from '../../state/reasoningTranslations';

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
    <Button variant="ghost" testId="reasoning-original-toggle" pressed={showOriginal} title={label} onClick={() => toggleReasoningOriginal(messageId)} className={`!px-0 ${className}`}>
      <Languages size={14} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </Button>
  );
}
