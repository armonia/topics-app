import { Send } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { ARIA_MOD_ENTER, MOD_ENTER } from '../../lib/shortcutLabel';
import { ButtonKey } from '../../ui/primitives/Chip';
import { Spinner } from './Spinner';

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
