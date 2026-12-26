/**
 * The explanation of a setting, reachable with a finger. A `title` alone exists
 * only under a mouse, so every explained field carries a small button that
 * opens its sentence as a visible line under it.
 */
import '../../lib/i18n-board-words';
import { useId, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { CircleHelp } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { FOCUS_RING } from '../../ui/shell/pressable';

/** `button` goes beside the field's name (never inside its `<label>`), `note` under the row. */
export function useFieldHelp(name: string, text: string): { button: ReactNode; note: ReactNode } {
  const tr = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  return {
    button: (
      <button
        type="button"
        aria-label={tr('board.settings.explain', { name })}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={text}
        data-testid="field-help"
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          'tap-expand flex shrink-0 items-center justify-center rounded-sm p-0.5 hover:bg-app-hover coarse:h-11 coarse:w-11',
          open ? 'text-app-text' : 'text-app-text-muted',
          FOCUS_RING,
        )}
      ><CircleHelp className="h-3.5 w-3.5" aria-hidden="true" /></button>
    ),
    note: open ? <p id={id} data-testid="field-help-note" className="text-mini leading-snug text-app-text-secondary">{text}</p> : null,
  };
}
