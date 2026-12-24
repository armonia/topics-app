/**
 * RENAMING IN PLACE: the name of an object becomes a field where it is written,
 * with the whole name selected. Enter saves, Escape puts the old name back, and
 * leaving the field saves, because clicking elsewhere is how most people finish.
 *
 * It takes the box of the text it replaces, so nothing around it moves. The
 * host is a row that opens, drags and answers keys: none of the gestures made in
 * the field reach it.
 */
import { useLayoutEffect, useRef, useState } from 'react';

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

export function RenameField({ value, onSave, onDone, onDraft, ariaLabel, className = '' }: {
  value: string;
  /** Called with a name that is not empty and not the old one. */
  onSave: (name: string) => unknown;
  /** The field is over, saved or not. `byKey`: ended from the keyboard, so the
   *  focus is still here to be handed back. */
  onDone: (byKey: boolean) => void;
  /** Every keystroke, for a host whose box grows with the text. */
  onDraft?: (draft: string) => void;
  ariaLabel: string;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  const field = useRef<HTMLInputElement>(null);
  // Unmounting a focused field blurs it: the end must count once.
  const over = useRef(false);

  // In the layout phase: the menu that asked for the rename gives the focus back
  // in its own cleanup, and leaves it alone once somebody holds it.
  useLayoutEffect(() => {
    const input = field.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    // Selected backwards, or a long name shows its tail.
    input.setSelectionRange(0, input.value.length, 'backward');
    input.scrollLeft = 0;
  }, []);

  const finish = (save: boolean, byKey: boolean) => {
    if (over.current) return;
    over.current = true;
    const name = draft.replace(/\s+/g, ' ').trim();
    const row = byKey ? field.current?.parentElement?.closest<HTMLElement>('[tabindex]') : null;
    if (save && name && name !== value) onSave(name);
    onDone(byKey);
    row?.focus({ preventScroll: true });
  };

  return (
    <input
      ref={field}
      type="text"
      data-rename-field=""
      data-testid="rename-field"
      value={draft}
      aria-label={ariaLabel}
      maxLength={120}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => { setDraft(e.target.value); onDraft?.(e.target.value); }}
      onBlur={() => finish(true, false)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') { e.preventDefault(); finish(true, true); }
        if (e.key === 'Escape') { e.preventDefault(); finish(false, true); }
      }}
      onClick={stop}
      onDoubleClick={stop}
      onMouseDown={stop}
      onPointerDown={stop}
      onTouchStart={stop}
      onContextMenu={stop}
      // 16px under a finger: below that iOS zooms the page on focus.
      className={`min-w-0 select-text rounded-sm bg-surface px-1 font-normal not-italic text-app-text outline-none ring-1 ring-inset ring-primary coarse:text-title ${className}`}
    />
  );
}
