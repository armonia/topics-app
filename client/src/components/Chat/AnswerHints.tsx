/** The keys of an option, drawn inside it: its number before the words, the key that gives it after them. */
import { Send } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { ARIA_MOD_ENTER, ENTER, MOD_ENTER } from '../../lib/shortcutLabel';
import { ButtonKey } from '../../ui/primitives/Chip';
import { Spinner } from '../Shared/Spinner';

/** Past the ninth there is no number to press. */
export function OptionNumber({ at, on, fill = false }: { at: number; on: boolean; fill?: boolean }) {
  return at < 9 ? <ButtonKey keys={String(at + 1)} tone={fill ? 'fill' : on ? 'on' : 'plain'} /> : null;
}

/** Only on the highlighted option; its room is kept on the others, so no option changes width. */
export function OptionEnter({ on, consent, fill = false }: { on: boolean; consent: boolean; fill?: boolean }) {
  return <ButtonKey keys={consent ? MOD_ENTER : ENTER} tone={fill ? 'fill' : 'plain'} shown={on} />;
}

/** The button that sends a form the agent waits for, with its key. */
export function SendAnswer({ submitting, ready }: { submitting: boolean; ready: boolean }) {
  const tr = useT();
  return (
    <button type="submit" data-answer-send="" aria-keyshortcuts={ARIA_MOD_ENTER} disabled={submitting || !ready} className="flex items-center gap-1.5 px-3.5 py-1.5 text-prose font-medium rounded-md bg-primary text-white hover:bg-primary-hover disabled:bg-app-text-muted/30 disabled:cursor-not-allowed">
      {submitting ? <Spinner size={11} box={13} tone="current" /> : <Send size={13} />}
      {submitting ? tr('ask.sending') : tr('ask.send')}
      <ButtonKey keys={MOD_ENTER} tone={ready && !submitting ? 'fill' : 'plain'} />
    </button>
  );
}
