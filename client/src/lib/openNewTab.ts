/** A new tab with the field in it, where the person is: in the project in front, or in the app's own row (⌘T, ⌘N, the «+» of the header). */
export const NEW_TAB_EVENT = 'topics:new-tab';

export function openNewTab(): void {
  window.dispatchEvent(new CustomEvent(NEW_TAB_EVENT));
}
