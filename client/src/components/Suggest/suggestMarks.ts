/** The suggestions drawn in the editor: struck words, new words, notes (FILE-32). */
import { Facet, StateEffect, StateField, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { changedPart, corrections, type Correction, type Note } from '../../lib/suggest/corrections';

export const originalText = Facet.define<string, string>({ combine: (v) => v[0] ?? '' });
export const setNotes = StateEffect.define<Note[]>();

export const notesField = StateField.define<Note[]>({
  create: () => [],
  update(notes, tr) {
    for (const e of tr.effects) if (e.is(setNotes)) return e.value;
    if (!tr.docChanged) return notes;
    return notes.map((n) => {
      const from = tr.changes.mapPos(n.from, 1);
      return { ...n, from, to: Math.max(from, tr.changes.mapPos(n.to, -1)) };
    });
  },
});

export const correctionsField = StateField.define<Correction[]>({
  create: (state) => corrections(state.facet(originalText), state.doc.toString()),
  update: (value, tr) => (tr.docChanged ? corrections(tr.state.facet(originalText), tr.state.doc.toString()) : value),
});

/** The struck words. A line break among them is drawn as an arrow, then breaks. */
class Removed extends WidgetType {
  constructor(readonly text: string, readonly index: number) { super(); }
  eq(other: Removed) { return other.text === this.text && other.index === this.index; }
  toDOM() {
    const el = document.createElement('del'); // allow-italian: the HTML element name
    el.className = 'cm-suggest-del';
    el.dataset.correction = String(this.index);
    this.text.split('\n').forEach((line, i) => {
      if (i) el.append('↵', document.createElement('br'));
      el.append(line);
    });
    return el;
  }
  ignoreEvent() { return false; }
}

/** An added line break has no letters of its own to mark. */
class AddedBreak extends WidgetType {
  constructor(readonly index: number) { super(); }
  eq(other: AddedBreak) { return other.index === this.index; }
  toDOM() {
    const el = document.createElement('ins');
    el.className = 'cm-suggest-ins';
    el.dataset.correction = String(this.index);
    el.textContent = '↵';
    return el;
  }
}

function draw(state: EditorState): DecorationSet {
  const out: Range<Decoration>[] = [];
  const doc = state.doc.toString();
  state.field(correctionsField).forEach((c, index) => {
    const part = changedPart(c);
    // Text only removed stays after the caret, so backspacing walks left.
    if (part.removed) out.push(Decoration.widget({ widget: new Removed(part.removed, index), side: part.to > part.from ? -1 : 1 }).range(part.from));
    if (part.to > part.from) {
      out.push(Decoration.mark({ tagName: 'ins', class: 'cm-suggest-ins', attributes: { 'data-correction': String(index) } }).range(part.from, part.to));
      for (let at = doc.indexOf('\n', part.from); at !== -1 && at < part.to; at = doc.indexOf('\n', at + 1)) {
        out.push(Decoration.widget({ widget: new AddedBreak(index), side: 1 }).range(at));
      }
    }
  });
  state.field(notesField).forEach((n, index) => {
    if (n.to > n.from) out.push(Decoration.mark({ class: 'cm-suggest-note', attributes: { 'data-note': String(index) } }).range(n.from, n.to));
  });
  return Decoration.set(out, true);
}

export const suggestDecorations = EditorView.decorations.compute(['doc', correctionsField, notesField], draw);

export const suggestTheme = EditorView.theme({
  '&': { color: 'var(--color-app-text)', backgroundColor: 'transparent', fontSize: '15px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.7' },
  '.cm-content': { padding: '12px 0', caretColor: 'var(--color-app-text)' },
  '.cm-line': { padding: '0 16px' },
  '.cm-suggest-del': { color: '#dc2626', textDecoration: 'line-through', cursor: 'pointer' },
  '.cm-suggest-ins': { color: '#15803d', textDecoration: 'underline', backgroundColor: 'rgba(34,197,94,0.14)', cursor: 'pointer' },
  '.cm-suggest-note': { backgroundColor: 'rgba(250,204,21,0.35)', borderBottom: '2px solid #eab308', cursor: 'pointer' },
});

/** The same two colours, lighter on a dark surface. */
export const suggestDarkTheme = EditorView.theme({
  '.cm-suggest-del': { color: '#f87171' },
  '.cm-suggest-ins': { color: '#4ade80' },
  '.cm-cursor': { borderLeftColor: 'var(--color-app-text)' },
}, { dark: true });
