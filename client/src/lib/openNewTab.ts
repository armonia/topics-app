import { flushSync } from 'react-dom';

/** A new tab with the field in it, where the person is: in the project in front, or in the app's own row (⌘T, ⌘N, the «+» of the header). */
export const NEW_TAB_EVENT = 'topics:new-tab';

/** The tab is there, with the caret in its field, when this returns: React
 *  leaves what a made-up event asks for to a later task, and a letter typed
 *  before that task went into the field the person had just left. */
export function openNewTab(): void {
  flushSync(() => { window.dispatchEvent(new CustomEvent(NEW_TAB_EVENT)); });
}
