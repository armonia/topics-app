import { useRef, useState } from 'react';
import { useDraft } from '../../hooks/useDraft';
import { autoGrow } from '../../lib/autoGrow';

/**
 * A text edited where it stands: leaving the field saves, Esc gives up.
 *
 * `onDone` gets the new text, or `null` when there is nothing to save. The text
 * is compared with the one the person STARTED from, not with the value of now:
 * a field opened and left alone must not undo what an agent wrote meanwhile.
 *
 * Until the save is confirmed (or Esc gives it up) the text is a draft under
 * `draftId`: opening the field again, after a restart too, brings it back.
 *
 * Esc is claimed here (`preventDefault`), or the surface around the field takes
 * the same key and closes: it listens on the window, and by then this field is
 * already gone.
 */
export function InlineTextArea({ draftId, value, onDone, label, placeholder }: {
  draftId: string;
  value: string;
  /** Answers whether the server has the text; `false` keeps the draft. */
  onDone: (next: string | null) => Promise<boolean> | undefined;
  /** Accessible name: in place, nothing around the field names it. */
  label: string;
  placeholder: string;
}) {
  const [start] = useState(() => value.trim());
  const [draft, setDraft, dropText] = useDraft(draftId, value);
  const cancelled = useRef(false);
  return (
    <textarea
      autoFocus value={draft} rows={1} ref={autoGrow}
      onChange={(e) => { setDraft(e.target.value); autoGrow(e.currentTarget); }}
      onBlur={() => {
        const next = draft.trim();
        if (cancelled.current || next === start || next === value.trim()) {
          dropText();
          void onDone(null);
          return;
        }
        void onDone(next)?.then((ok) => { if (ok) dropText(draft); });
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
