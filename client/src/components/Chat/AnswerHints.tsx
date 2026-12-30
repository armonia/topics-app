/** The keys of an option, drawn inside it: its number before the words, the key that gives it after them. */
import { ENTER, MOD_ENTER } from '../../lib/shortcutLabel';
import { ButtonKey } from '../../ui/primitives/Chip';

/** Past the ninth there is no number to press. */
export function OptionNumber({ at, on, fill = false }: { at: number; on: boolean; fill?: boolean }) {
  return at < 9 ? <ButtonKey keys={String(at + 1)} tone={fill ? 'fill' : on ? 'on' : 'plain'} /> : null;
}

/** Only on the highlighted option; its room is kept on the others, so no option changes width. */
export function OptionEnter({ on, consent, fill = false }: { on: boolean; consent: boolean; fill?: boolean }) {
  return <ButtonKey keys={consent ? MOD_ENTER : ENTER} tone={fill ? 'fill' : 'plain'} shown={on} />;
}
