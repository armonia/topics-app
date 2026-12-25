import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useUnsavedField } from '../../hooks/useUnsavedText';
import { isComposingKey } from '../../lib/isComposingKey';

/**
 * The title of a card, in edit. What the person typed ends in two ways only:
 * saved, or thrown away with Esc (WINDOW-08). So it remembers the title the edit
 * began from: if the card has another one now, leaving the field is no choice.
 */
export function useTitleEdit(taskId: string, shown: string | undefined, write: (text: string) => Promise<boolean>) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  /** The title the draft began from, `null` with no draft. */
  const [base, setBase] = useState<string | null>(null);
  const draftNow = useRef('');
  /** Taken up again, and not typed in since. */
  const [untouched, setUntouched] = useState(false);
  const cancelled = useRef(false);
  const saving = useRef(false);
  const put = (text: string) => { draftNow.current = text; setDraft(text); };

  const kept = useUnsavedField(`task:${taskId}:title`, (left) => {
    setUntouched(true);
    put(left.text);
    setBase(left.base);
    setEditing(true);
  });
  const { settle } = kept;

  // Left by a window that died while it was saving: the title got there.
  if (untouched && draft.trim() === shown) {
    setUntouched(false);
    setBase(null);
    setEditing(false);
  }
  // With no draft there is nothing to keep.
  useEffect(() => { if (base === null) settle(); }, [base, settle]);

  const changedTo = editing && base !== null && shown !== undefined && shown !== base && draft.trim() !== shown ? shown : null;

  const drop = () => { setBase(null); setEditing(false); };
  const start = () => {
    if (shown === undefined) return;
    // A draft whose save failed is still here: it goes on from there.
    if (base === null) { put(shown); setBase(shown); }
    setEditing(true);
  };
  const edit = (text: string) => {
    setUntouched(false);
    put(text);
    kept.typed(base ?? shown ?? '', text);
  };
  /** `mine`: the person has seen the other title and wants this one. */
  const save = async (mine: boolean) => {
    if (cancelled.current) { cancelled.current = false; drop(); return; }
    const text = draft.trim();
    if (shown === undefined || saving.current) return;
    if (!text || text === shown || text === base) { drop(); return; }
    if (changedTo !== null && !mine) return;
    setEditing(false);
    saving.current = true;
    const saved = await kept.saving(text, () => write(text));
    saving.current = false;
    if (!saved) return;
    if (draftNow.current.trim() === text) { setBase(null); setEditing(false); } else setBase(text);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    // Nor for the card, which closes on Escape.
    if (isComposingKey(e.nativeEvent)) { e.stopPropagation(); return; }
    if (e.key === 'Escape') { e.preventDefault(); cancelled.current = true; e.currentTarget.blur(); }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void save(true); }
  };
  return { editing, draft, changedTo, start, edit, save, drop, onKeyDown };
}

export type TitleEdit = ReturnType<typeof useTitleEdit>;
