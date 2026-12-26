/**
 * The explanation of a setting, reachable with a finger. A `title` alone exists
 * only under a mouse, so every explained field carries a small button that
 * opens its sentence as a visible line under it.
 */
import '../../lib/i18n-board-words';
import { useId, useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { HelpButton } from '../../ui/primitives/Button';

/** `button` goes beside the field's name (never inside its `<label>`), `note` under the row. */
export function useFieldHelp(name: string, text: string): { button: ReactNode; note: ReactNode } {
  const tr = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  return {
    button: (
      <HelpButton
        label={tr('board.settings.explain', { name })}
        title={text}
        expanded={open}
        controls={open ? id : undefined}
        testId="field-help"
        onClick={() => setOpen((v) => !v)}
      />
    ),
    note: open ? <p id={id} data-testid="field-help-note" className="text-mini leading-snug text-app-text-secondary">{text}</p> : null,
  };
}
