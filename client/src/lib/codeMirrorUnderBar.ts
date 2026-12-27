/**
 * An editor whose text passes under the title bar (CHROME-UNDER-01): the room
 * is the text's own top padding (index.css), and a jump (the cursor, a found
 * word, a line asked for) stops below the bar instead of behind it.
 */
import { EditorView, ViewPlugin } from '@codemirror/view';

const roomAbove = (el: Element) => Number.parseFloat(getComputedStyle(el).getPropertyValue('--chat-gutter')) || 0;

export const codeMirrorUnderBar = [
  ViewPlugin.define((view) => {
    view.scrollDOM.classList.add('under-chrome-scroll');
    return {};
  }),
  EditorView.scrollMargins.of((view) => ({ top: roomAbove(view.dom) })),
];

/** The same line for the sides of a diff, which scroll together in the box around them. */
export const codeMirrorBelowBar = EditorView.scrollMargins.of((view) => ({ top: roomAbove(view.dom) }));
