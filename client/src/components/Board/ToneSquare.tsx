/** The mark that stands for a card: what colour means what is `statusVisual.ts`; the grey one is a card nobody is on. */
import { TONE_SQUARE } from './toneSquareClass';
import type { CardTone } from './overviewModel';

export function ToneSquare({ tone, className = '' }: { tone: CardTone; className?: string }) {
  return <span data-tone={tone} aria-hidden="true" className={`${TONE_SQUARE[tone]} ${className}`} />;
}
