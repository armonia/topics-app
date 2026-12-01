import { useRef, useState } from 'react';
import { autoGrow } from '../../lib/autoGrow';

/**
 * A text edited where it stands: leaving the field saves, Esc gives up.
 *
 * `onDone` gets the new text, or `null` when there is nothing to save. The text
 * is compared with the one the person STARTED from, not with the value of now:
 * a field opened and left alone must not undo what an agent wrote meanwhile.
 *
 * Esc is claimed here (`preventDefault`), or the surface around the field takes
 * the same key and closes: it listens on the window, and by then this field is
 * already gone.
 */
export function InlineTextArea({ value, onDone, label, placeholder }: {
  value: string;
  onDone: (next: string | null) => void;
  /** Accessible name: in place, nothing around the field names it. */
  label: string;
  placeholder: string;
}) {
  const [start] = useState(() => value.trim());
  const [draft, setDraft] = useState(value);
  const cancelled = useRef(false);
  return (
    <textarea
      autoFocus value={draft} rows={1} ref={autoGrow}
      onChange={(e) => { setDraft(e.target.value); autoGrow(e.currentTarget); }}
      onBlur={() => {
        const next = draft.trim();
        onDone(cancelled.current || next === start ? null : next);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        cancelled.current = true;
        e.currentTarget.blur();
      }}
      aria-label={label}
      placeholder={placeholder}
      className="block w-full resize-none overflow-hidden rounded-sm bg-app-inset px-1.5 py-0.5 text-body-lg leading-5 text-app-text-heading outline-none"
    />
  );
}
