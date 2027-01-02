/**
 * CORRECT A TEXT WHERE IT IS READ (FILE-32). The text is written in directly;
 * what changed stays marked, a phrase can carry a note, and one button hands
 * everything to the chat. It saves by itself. The text it started from is never
 * written over: the agent decides, correction by correction, what goes in.
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, X } from 'lucide-react';
import { EditorState } from '@codemirror/state';
import { drawSelection, EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { useT } from '../../hooks/useT';
import { useRefMirror } from '../../hooks/useRefMirror';
import { useTopics } from '../../contexts/TopicsContext';
import { Menu } from '../Shared/Menu';
import { appToast } from '../../state/appToast';
import { allNotes, hasSuggestions, loadReview, saverFor, type Review, type SaveState } from '../../lib/suggest/store';
import { deliveryText } from '../../lib/suggest/delivery';
import { deliver, type DeliveryTarget } from '../../lib/suggest/deliver';
import type { Note } from '../../lib/suggest/corrections';
import { correctionsField, notesField, originalText, setNotes, suggestDarkTheme, suggestDecorations, suggestTheme } from './suggestMarks';
import '../../lib/i18n-suggest-words';

interface Props {
  /** Where the review is kept. */
  reviewKey: string;
  /** The text as it is where it was opened. */
  text: string;
  target: DeliveryTarget;
  /** A file: its path goes in the message, so the agent knows which one. */
  file?: string;
  onClose: () => void;
}

/** What floats next to the words: undo one correction, add a note, read one. `top` and `left` are on the window. */
type Float = { top: number; left: number } & (
  | { kind: 'undo'; index: number }
  | { kind: 'offer'; from: number; to: number }
  | { kind: 'read'; index: number }
);


const BUTTON = 'inline-flex items-center justify-center gap-1 rounded-md px-3 py-1.5 text-prose min-h-8 coarse:min-h-11 transition-colors';
const QUIET = `${BUTTON} text-app-text-muted hover:bg-app-hover`;
const MAIN = `${BUTTON} bg-primary text-white disabled:opacity-40`;

export function SuggestEditor({ reviewKey, text, target, file, onClose }: Props) {
  const tr = useT();
  const topics = useTopics();
  const [review, setReview] = useState<Review | null>(null);
  const [unread, setUnread] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [float, setFloat] = useState<Float | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  /** An empty point on the window the menu hangs from: the words have no element of their own. */
  const anchorRef = useRef<HTMLSpanElement>(null);
  /** The text is part of the menu: a press on another change goes there at once. */
  const boxRef = useRef<HTMLDivElement>(null);
  const insideMenu = useMemo(() => [boxRef], []);
  const reviewRef = useRef<Review | null>(null);
  const saver = useMemo(() => saverFor(reviewKey), [reviewKey]);
  const textRef = useRefMirror(text);

  const commit = (patch: Partial<Review>) => {
    if (!reviewRef.current) return;
    const next = { ...reviewRef.current, ...patch, updatedAt: Date.now() };
    reviewRef.current = next;
    setReview(next);
    saver.save(next);
  };
  const commitRef = useRefMirror(commit);
  const trRef = useRefMirror(tr);

  useEffect(() => {
    let gone = false;
    void loadReview(reviewKey, textRef.current).then((loaded) => {
      if (gone) return;
      if (!loaded) { setUnread(true); return; }
      reviewRef.current = loaded;
      setUnread(false);
      setReview(loaded);
    });
    return () => { gone = true; };
  }, [reviewKey, attempt, textRef]);

  const loaded = review !== null;
  useEffect(() => {
    const start = reviewRef.current;
    if (!loaded || !start || !host.current) return;
    const dark = document.documentElement.classList.contains('dark');
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: start.text,
        extensions: [
          originalText.of(start.original),
          notesField.init(() => start.notes),
          correctionsField,
          suggestDecorations,
          history(),
          drawSelection(),
          keymap.of([...historyKeymap, ...defaultKeymap]),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ 'aria-label': trRef.current('suggest.field'), spellcheck: 'true', autocapitalize: 'sentences' }),
          // Before the light one: of two themes, the first wins.
          ...(dark ? [suggestDarkTheme] : []),
          suggestTheme,
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              // Typing after a delivery: these are new suggestions, not sent yet.
              const pending = reviewRef.current?.pending;
              const moved = pending && { ...pending, from: u.changes.mapPos(pending.from, 1), to: u.changes.mapPos(pending.to, -1) };
              commitRef.current({ text: u.state.doc.toString(), notes: u.state.field(notesField), pending: moved ?? null, sentAt: null });
              setFloat(null);
              return;
            }
            if (!u.selectionSet) return;
            const { from, to } = u.state.selection.main;
            if (from === to) { setFloat((f) => (f?.kind === 'offer' ? null : f)); return; }
            u.view.requestMeasure({
              key: 'suggest-offer',
              read: (v) => v.coordsAtPos(to, -1),
              write: (at) => { if (at) setFloat({ kind: 'offer', from, to, top: at.bottom, left: at.left }); },
            });
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => { viewRef.current = null; view.destroy(); };
  }, [loaded, reviewKey, commitRef, trRef]);

  useEffect(() => saver.listen(setSaveState), [saver]);
  useEffect(() => () => { void saver.flush(); }, [saver]);

  // Fixed on the window, so a scroll of the person's leaves it behind: it goes.
  useEffect(() => {
    if (!float) return;
    const drop = () => setFloat(null);
    window.addEventListener('wheel', drop, { passive: true });
    window.addEventListener('touchmove', drop, { passive: true });
    return () => {
      window.removeEventListener('wheel', drop);
      window.removeEventListener('touchmove', drop);
    };
  }, [float]);

  const onClick = (e: ReactMouseEvent) => {
    const view = viewRef.current;
    if (!view || !view.state.selection.main.empty) return;
    const hit = (e.target as HTMLElement).closest<HTMLElement>('[data-correction], [data-note]');
    if (!hit) { setFloat(null); return; }
    const rect = hit.getBoundingClientRect();
    const at = { top: rect.bottom, left: rect.left };
    if (hit.dataset.correction !== undefined) setFloat({ kind: 'undo', index: Number(hit.dataset.correction), ...at });
    else setFloat({ kind: 'read', index: Number(hit.dataset.note), ...at });
  };

  const undoOne = (index: number) => {
    const view = viewRef.current;
    const c = view?.state.field(correctionsField)[index];
    if (!view || !c) return;
    view.dispatch({ changes: { from: c.fromB, to: c.toB, insert: c.before }, userEvent: 'input.revert' });
    setFloat(null);
  };

  const putNotes = (notes: Note[], pending: Note | null) => {
    viewRef.current?.dispatch({ effects: setNotes.of(notes) });
    commit({ notes, pending, sentAt: null });
    setFloat(null);
  };

  const startNote = (f: Extract<Float, { kind: 'offer' }>) => {
    const view = viewRef.current;
    const current = reviewRef.current;
    if (!view || !current) return;
    // A note still half written is filed, not replaced.
    putNotes(allNotes(current), { from: f.from, to: f.to, quote: view.state.sliceDoc(f.from, f.to), note: '' });
    // The words are held in `pending`: the field opens under the text.
    view.dispatch({ selection: { anchor: f.to } });
  };

  const addNote = () => {
    const current = reviewRef.current;
    if (current?.pending?.note.trim()) putNotes(allNotes(current), null);
  };

  const send = () => {
    const current = reviewRef.current;
    if (!current) return;
    const notes = allNotes(current);
    const message = deliveryText(current.original, current.text, notes, tr, file);
    const went = deliver(target, message, topics);
    if (!went) { appToast.error(tr('suggest.noChat')); return; }
    const sentAt = Date.now();
    commit({ notes, sentAt, pending: null });
    void saver.flush();
    const back = () => {
      saver.unsend(sentAt);
      appToast.error(tr('suggest.notSent'));
    };
    void went.sent.then((ok) => { if (!ok) back(); }, back);
    appToast.success(tr('suggest.sent'));
    if (went.topicId) window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: went.topicId, mode: 'permanent', reveal: true } }));
    onClose();
  };

  const status = saveState === 'saved' ? tr('suggest.saved')
    : saveState === 'saving' ? tr('suggest.saving')
      : saveState === 'local' ? tr('suggest.savedHereOnly')
        : tr('suggest.saveFailed');

  return (
    <div data-testid="suggest-editor" className="flex flex-col min-h-0 min-w-0 flex-1 text-left font-sans">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-app-border">
        <span data-testid="suggest-status" aria-live="polite" className={`text-mini ${saveState === 'failed' || saveState === 'local' ? 'text-red-500' : 'text-app-text-muted'}`}>
          {review ? status : ''}
        </span>
        {review?.sentAt ? <span className="inline-flex items-center gap-1 text-mini text-app-text-muted"><Check size={12} />{tr('suggest.delivered')}</span> : null}
        <span className="flex-1" />
        <button type="button" data-testid="suggest-close" className={QUIET} onClick={onClose}><X size={14} />{tr('suggest.close')}</button>
        <button type="button" data-testid="suggest-send" className={MAIN} disabled={!review || !hasSuggestions(review)} onClick={send}>{tr('suggest.send')}</button>
      </div>
      {review && review.original !== text.replace(/\r\n?/g, '\n') && (
        <p className="px-4 py-1.5 text-mini text-app-text-muted">{tr('suggest.movedOn')}</p>
      )}
      {unread && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-3 text-prose text-red-500">
          {tr('suggest.unread')}
          <button type="button" className={QUIET} onClick={() => setAttempt((n) => n + 1)}>{tr('suggest.retry')}</button>
        </div>
      )}
      <div ref={boxRef} className="flex-1 min-h-24 overflow-auto" onClick={onClick}>
        <div ref={host} />
      </div>
      {float && createPortal(
        <span ref={anchorRef} aria-hidden className="fixed size-px" style={{ top: float.top, left: float.left }} />,
        document.body,
      )}
      {float && review && (
        <Menu
          key={`${float.top}:${float.left}`}
          open
          anchorRef={anchorRef}
          onClose={() => setFloat(null)}
          // The selection and the caret stay where they are, in the text.
          unmanagedFocus
          restoreFocus={false}
          sheet="none"
          extraRefs={insideMenu}
          testId="suggest-float"
        >
          {float.kind === 'undo' && <button type="button" data-testid="suggest-undo" className={`${QUIET} w-full whitespace-nowrap`} onClick={() => undoOne(float.index)}>{tr('suggest.undo')}</button>}
          {float.kind === 'offer' && (
            // The press must not take the selection away before the click.
            <button type="button" data-testid="suggest-note" className={`${QUIET} w-full whitespace-nowrap`} onMouseDown={(e) => e.preventDefault()} onClick={() => startNote(float)}>{tr('suggest.addNote')}</button>
          )}
          {float.kind === 'read' && review.notes[float.index] && (
            <div className="px-3 py-1 text-prose">
              <p className="whitespace-pre-wrap break-words">{review.notes[float.index]!.note}</p>
              <button type="button" className={QUIET} onClick={() => putNotes(review.notes.filter((_, i) => i !== float.index), review.pending ?? null)}>{tr('suggest.removeNote')}</button>
            </div>
          )}
        </Menu>
      )}
      {/* Under the text and not floating: a phone's keyboard moves the page, and a note half written is still here next visit. */}
      {review?.pending && (
        <div className="border-t border-app-border p-2">
          <p className="px-1 pb-1 text-mini text-app-text-muted truncate">«{review.pending.quote}»</p>
          <textarea
            autoFocus
            data-testid="suggest-note-field"
            aria-label={tr('suggest.notePlaceholder')}
            placeholder={tr('suggest.notePlaceholder')}
            value={review.pending.note}
            rows={2}
            className="w-full rounded-md border border-app-border bg-transparent p-2 text-prose"
            onChange={(e) => commit({ pending: { ...review.pending!, note: e.target.value }, sentAt: null })}
          />
          <div className="flex justify-end gap-1">
            <button type="button" className={QUIET} onClick={() => commit({ pending: null })}>{tr('suggest.cancel')}</button>
            <button type="button" data-testid="suggest-note-add" className={MAIN} disabled={!review.pending.note.trim()} onClick={addNote}>{tr('suggest.add')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
